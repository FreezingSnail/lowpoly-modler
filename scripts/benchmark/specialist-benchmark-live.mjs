#!/usr/bin/env node
/**
 * Live matched A/B/C specialist-workflow capture and host orchestration.
 *
 * Runs real OpenCode CLI sessions on one matched disposable-project brief:
 *   A ordinary-compact (one context, ordinary compact helper, deliverable prompt only)
 *   B staged-single-context (one context, trusted guided specialist config)
 *   C staged-isolated-specialists (fresh role-configured OpenCode contexts,
 *     sequential single writer, fresh read-only reviewer routing findings)
 *
 * Every arm run starts from a freshly launched blank native project, records
 * real public MCP tool calls/usage/renders/helper+app identity, scores fixed
 * view renders blind with the deterministic rubric, and builds the validated
 * specialist-benchmark model-run report. Nothing here fabricates model output.
 *
 *   node scripts/benchmark/specialist-benchmark-live.mjs \
 *     --app "/path/to/Lowpoly Modler.app" \
 *     --sequence A,B,C --evidence-dir evidence/lowpoly-modler-ej2.14 \
 *     --report-out scripts/benchmark/specialist-benchmark-live-report.json
 */
import { inspectionData } from '../inspection-result.mjs'
import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { decode } from 'fast-png'

import { KNOWN_TOOLS, sanitizeEvent } from './event-recorder.mjs'
import {
  buildHadalReport,
  buildSpecialistReport,
  checkHadalInputProvisioning,
  loadHadalScenario,
  loadSpecialistBrief,
  sha256Hex,
  validateHadalReport,
  validateSpecialistReport,
} from './specialist-benchmark.mjs'
import { resetApp } from './deepseek-compact-capture.mjs'

const HERE = new URL('./', import.meta.url)
const ROOT = path.resolve(fileURLToPath(new URL('../../', HERE)))
const KNOWN_TOOL_SET = new Set(KNOWN_TOOLS)
const HELPER_PROFILE = 'compact'
const PROTOCOL_VERSION = '2025-11-25'
const MODEL_REQUESTED = 'opencode-go/deepseek-v4.1-flash'
const MODEL = {
  id: 'deepseek-v4.1-flash',
  provider: 'opencode-go',
  variant: 'default',
  requested: MODEL_REQUESTED,
  version: null,
  versionStatus: 'unavailable',
}
const EXPECTED_HELPER = {
  buildId: 'd481a18341690ae2',
  catalogFingerprint: 'fbd74137e733888e',
  profile: 'release',
  catalogProfile: 'compact',
  toolCount: 21,
  toolsListWireBytes: 65799,
  binarySha256: '9250051e3ef804ec7e190d15c5f5f66d027d1016fa30f096fb86409227d32309',
}
const RENDER_WIDTH = 512
const RENDER_HEIGHT = 512
const RENDER_BACKGROUND = [245, 245, 245]
const DEFAULT_SCRATCH_ROOT = path.join(
  tmpdir(),
  'opencode',
  'lowpoly-modler-ej2.14',
)
const DEFAULT_EVIDENCE_DIR = path.join(ROOT, 'evidence', 'lowpoly-modler-ej2.14')
const DEFAULT_REPORT_OUT = path.join(
  ROOT,
  'scripts',
  'benchmark',
  'specialist-benchmark-live-report.json',
)
const DEFAULT_BRIEF_PATH = path.join(
  ROOT,
  'scripts',
  'benchmark',
  'specialist-benchmark-brief.json',
)
const DEFAULT_HADAL_EVIDENCE_DIR = path.join(ROOT, 'evidence', 'lowpoly-modler-4m0.18')
const DEFAULT_HADAL_REPORT_OUT = path.join(
  ROOT,
  'scripts',
  'benchmark',
  'specialist-benchmark-hadal-live-report.json',
)
const DEFAULT_HADAL_SCRATCH_ROOT = path.join(
  tmpdir(),
  'opencode',
  'lowpoly-modler-4m0.18',
)
const HADAL_SIDE_CHANNEL_KINDS = [
  'archive-unpack',
  'filesystem-inspection',
  'external-script',
  'python',
  'node-script',
  'external-geometry-verification',
  'unsolicited-export',
  'other-external',
]
const UNSAFE_TEXT = /(?:\/(?:Users|home|private|tmp|var)\/|\bBearer\s|sk-[A-Za-z0-9])/
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TOOL_TIMEOUT_MS = 90000
const CONTEXT_MAX_WALL_MS = 300000

function fail(message) {
  throw new Error(message)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function isoNow() {
  return new Date().toISOString()
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(',')}]`
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(',')}}`
}

function safeReportText(value, fallback = null, max = 240) {
  if (typeof value !== 'string') return fallback
  let text = value.replace(/[\u0000-\u001f]+/g, ' ').trim()
  if (text.length === 0) return fallback
  if (UNSAFE_TEXT.test(text)) {
    text = text.replace(new RegExp(UNSAFE_TEXT.source, 'g'), '[redacted]')
  }
  if (text.length > max) text = `${text.slice(0, max - 3)}...`
  return text
}

function parseArgs(argv) {
  const options = {
    app: null,
    helper: null,
    brief: DEFAULT_BRIEF_PATH,
    sequence: 'A,B,C',
    designLabel: null,
    evidenceDir: null,
    reportOut: null,
    scratchRoot: null,
    wdioTestBuild: null,
    hadal: false,
    useExisting: false,
    skipBlinded: false,
    expectedBuildId: EXPECTED_HELPER.buildId,
    expectedFingerprint: EXPECTED_HELPER.catalogFingerprint,
    expectedBinarySha256: EXPECTED_HELPER.binarySha256,
    help: false,
  }
  const valueArgs = new Set([
    '--app',
    '--helper',
    '--brief',
    '--sequence',
    '--design-label',
    '--evidence-dir',
    '--report-out',
    '--scratch-root',
    '--wdio-test-build',
    '--expected-build-id',
    '--expected-fingerprint',
    '--expected-binary-sha256',
  ])
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--use-existing') {
      options.useExisting = true
      continue
    }
    if (arg === '--skip-blinded') {
      options.skipBlinded = true
      continue
    }
    if (arg === '--hadal') {
      options.hadal = true
      continue
    }
    if (valueArgs.has(arg)) {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--app') options.app = value
      if (arg === '--helper') options.helper = value
      if (arg === '--brief') options.brief = value
      if (arg === '--evidence-dir') options.evidenceDir = value
      if (arg === '--report-out') options.reportOut = value
      if (arg === '--scratch-root') options.scratchRoot = value
      if (arg === '--wdio-test-build') options.wdioTestBuild = value
      if (arg === '--expected-build-id') options.expectedBuildId = value
      if (arg === '--expected-fingerprint') options.expectedFingerprint = value
      if (arg === '--expected-binary-sha256') options.expectedBinarySha256 = value
      if (arg === '--sequence') {
        const seq = value
          .split(',')
          .map((entry) => entry.trim().toUpperCase())
          .filter(Boolean)
        if (seq.length === 0 || seq.some((entry) => !['A', 'B', 'C'].includes(entry))) {
          throw new Error('invalid sequence')
        }
        options.sequence = seq.join(',')
      }
      if (arg === '--design-label') options.designLabel = value
      continue
    }
    throw new Error('unknown argument')
  }
  if (options.evidenceDir === null) {
    options.evidenceDir = options.hadal ? DEFAULT_HADAL_EVIDENCE_DIR : DEFAULT_EVIDENCE_DIR
  }
  if (options.reportOut === null) {
    options.reportOut = options.hadal ? DEFAULT_HADAL_REPORT_OUT : DEFAULT_REPORT_OUT
  }
  if (options.scratchRoot === null) {
    options.scratchRoot = options.hadal ? DEFAULT_HADAL_SCRATCH_ROOT : DEFAULT_SCRATCH_ROOT
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/specialist-benchmark-live.mjs ' +
  '--app <Lowpoly Modler.app> [--helper <modler-mcp>] [--sequence A,B,C] ' +
  '[--design-label ABC] [--brief <brief.json>] [--hadal] [--evidence-dir <dir>] ' +
  '[--report-out <report.json>] [--wdio-test-build <dir>] [--use-existing] [--skip-blinded]'

function readJsonFile(filePath, fallback = null) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function listProcesses() {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
  if (result.status !== 0) return []
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d+)\s+(.*)$/.exec(line)
      return match ? { pid: Number(match[1]), command: match[2] } : null
    })
    .filter(Boolean)
}

function killProcessesMatching(fragment, { signal = 'SIGTERM' } = {}) {
  if (!fragment) return
  const self = process.pid
  const parent = process.ppid
  for (const entry of listProcesses()) {
    if (entry.pid === self || entry.pid === parent) continue
    if (!entry.command.includes(fragment)) continue
    try {
      process.kill(entry.pid, signal)
    } catch {
      // Process already exited.
    }
  }
}

async function killAndWait(fragments) {
  for (const fragment of fragments) {
    if (fragment) killProcessesMatching(fragment, { signal: 'SIGKILL' })
  }
  await sleep(500)
  for (const fragment of fragments) {
    if (fragment) killProcessesMatching(fragment, { signal: 'SIGKILL' })
  }
  await sleep(300)
}

class McpClient {
  constructor(helperPath, args = ['--profile', HELPER_PROFILE], env = null) {
    this.helperPath = helperPath
    this.args = args
    const childEnv = env && typeof env === 'object' ? { ...process.env, ...env } : process.env
    this.child = spawn(helperPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv })
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.records = []
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8')
      let index = this.buffer.indexOf('\n')
      while (index !== -1) {
        const line = this.buffer.slice(0, index).replace(/\r$/, '')
        this.buffer = this.buffer.slice(index + 1)
        if (line.trim().length > 0) {
          try {
            const message = JSON.parse(line)
            if (message.id !== undefined && this.pending.has(message.id)) {
              const entry = this.pending.get(message.id)
              this.pending.delete(message.id)
              clearTimeout(entry.timer)
              entry.resolve(message)
            }
          } catch {
            // Ignore diagnostics.
          }
        }
        index = this.buffer.indexOf('\n')
      }
    })
    this.child.stderr.on('data', () => {})
    this.child.on('error', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(new Error('mcp-spawn-failed'))
      }
      this.pending.clear()
    })
  }

  send(message) {
    if (!this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('mcp-stdin-closed')
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params, timeoutMs = TOOL_TIMEOUT_MS) {
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('mcp-timeout'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async initialize() {
    const response = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'specialist-benchmark-live', version: '1' },
    })
    if (!response.result) throw new Error('mcp-initialize-failed')
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
    return response.result
  }

  async callTool(tool, args, timeoutMs = TOOL_TIMEOUT_MS) {
    const startedAt = Date.now()
    const response = await this.request(
      'tools/call',
      { name: tool, arguments: args },
      timeoutMs,
    )
    const elapsedMs = Date.now() - startedAt
    if (response.error) throw new Error('mcp-tool-protocol-error')
    const result = response.result ?? {}
    const content = Array.isArray(result.content) ? result.content : []
    const textBlocks = content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
    const imageBlocks = content
      .filter((block) => block && block.type === 'image' && typeof block.data === 'string')
      .map((block) => ({ mimeType: block.mimeType ?? 'image/png', data: block.data }))
    let structured = result.structuredContent
    if (structured === undefined && textBlocks.length > 0) {
      try {
        structured = textBlocks[0].startsWith('# TOON 4.4\n')
          ? inspectionData(textBlocks[0])
          : JSON.parse(textBlocks[0])
      } catch {
        structured = undefined
      }
    }
    let errorCode = null
    if (result.isError === true) {
      const parsed = structured && typeof structured === 'object' ? structured : null
      if (parsed && typeof parsed.code === 'string' && /^[a-z][a-z0-9-]*$/.test(parsed.code)) {
        errorCode = parsed.code
      } else {
        const match = /"code"\s*:\s*"([a-z][a-z0-9-]*)"/.exec(textBlocks.join('\n'))
        errorCode = match ? match[1] : 'tool-error'
      }
    }
    this.records.push({
      tool,
      inputBytes: Buffer.byteLength(stableJson(args), 'utf8'),
      outputBytes: Buffer.byteLength(textBlocks.join('\n'), 'utf8'),
      elapsedMs,
      errorCode,
    })
    return {
      isError: result.isError === true,
      errorCode,
      structuredContent: structured,
      text: textBlocks.join('\n'),
      images: imageBlocks,
    }
  }

  close() {
    try {
      this.child.stdin?.end()
    } catch {
      // Ignore.
    }
    try {
      this.child.kill('SIGTERM')
    } catch {
      // Ignore.
    }
  }
}

async function queryWithPagination(client, tool, baseArgs, maxPages = 30) {
  const items = []
  let cursor = null
  let firstStructured = null
  for (let page = 0; page < maxPages; page += 1) {
    const args =
      cursor === null
        ? baseArgs
        : {
            ...baseArgs,
            query:
              baseArgs.query && typeof baseArgs.query === 'object'
                ? { ...baseArgs.query, cursor }
                : { cursor },
          }
    const result = await client.callTool(tool, args)
    if (result.isError) {
      return { error: result.errorCode ?? 'tool-error', items, structured: firstStructured }
    }
    const structured = result.structuredContent
    if (page === 0) firstStructured = structured
    if (structured && Array.isArray(structured.items)) items.push(...structured.items)
    const next = structured?.nextCursor ?? null
    if (next === null || next === undefined) break
    cursor = next
  }
  return { error: null, items, structured: firstStructured }
}

async function probeHelperDetailed(helperPath, helperArgs, expected = {}) {
  const binarySha256 = sha256Buffer(await readFile(helperPath))
  const child = spawn(helperPath, helperArgs, { stdio: ['pipe', 'pipe', 'pipe'] })
  const responses = new Map()
  let buffer = ''
  let stderr = ''
  const writeFrame = (value) => {
    if (!child.stdin || child.stdin.destroyed) return
    try {
      child.stdin.write(`${JSON.stringify(value)}\n`)
    } catch {
      // Child ended.
    }
  }
  const result = await new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {
        // Ignore.
      }
      resolve(value)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'probe-timeout' }), 10000)
    child.on('error', () => finish({ ok: false, error: 'probe-spawn-failed' }))
    child.on('close', () => {
      if (!settled) finish({ ok: true })
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.trim().length > 0) {
          try {
            const parsed = JSON.parse(line)
            if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
              responses.set(parsed.id, { line, message: parsed })
            }
            if (parsed?.id === 1) {
              writeFrame({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
              writeFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
            }
            if (parsed?.id === 2) finish({ ok: true })
          } catch {
            // Ignore diagnostics.
          }
        }
        index = buffer.indexOf('\n')
      }
    })
    writeFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'specialist-live-probe', version: '1' },
      },
    })
  })
  if (!result.ok) fail(`helper probe failed: ${result.error}`)
  if (stderr.includes('invalid-host-config')) fail('helper config rejected')
  const init = responses.get(1)?.message?.result
  const tools = responses.get(2)?.message?.result
  const toolsLine = responses.get(2)?.line ?? ''
  if (!init || !tools) fail('helper probe missing response')
  const identity = init._meta?.['modler/buildIdentity']
  if (!identity) fail('helper probe missing build identity')
  if (identity.buildId !== expected.buildId) fail('helper build id drift')
  if (identity.catalogFingerprint !== expected.fingerprint) {
    fail('helper catalog fingerprint drift')
  }
  if (identity.profile !== EXPECTED_HELPER.profile) fail('helper profile drift')
  if (identity.catalogProfile !== EXPECTED_HELPER.catalogProfile) {
    fail('helper catalog profile drift')
  }
  if (binarySha256 !== expected.binarySha256) fail('helper binary sha drift')
  const toolList = Array.isArray(tools.tools) ? tools.tools : []
  const toolNames = toolList.map((tool) => tool.name)
  const readOnlyByTool = {}
  for (const tool of toolList) {
    readOnlyByTool[tool.name] = tool.annotations?.readOnlyHint === true
  }
  return {
    serverName: init.serverInfo?.name ?? 'unknown',
    serverVersion: init.serverInfo?.version ?? 'unknown',
    protocolVersion: init.protocolVersion ?? 'unknown',
    buildId: identity.buildId,
    catalogFingerprint: identity.catalogFingerprint,
    profile: identity.profile,
    catalogProfile: identity.catalogProfile,
    schemaFingerprint: identity.schemaFingerprint ?? null,
    binarySha256,
    toolCount: toolNames.length,
    toolsListWireBytes: Buffer.byteLength(toolsLine, 'utf8'),
    toolNames,
    readOnlyByTool,
    specialistMeta: init._meta?.['modler/specialist'] ?? null,
    expectedCatalogFingerprint: expected.fingerprint,
    identityStatus: 'match',
    verified: true,
    verifiedWith: 'specialist-benchmark-live-probe',
  }
}

function readHostIdentity() {
  let version = 'unknown'
  const result = spawnSync('opencode', ['--version'], { encoding: 'utf8' })
  if (result.status === 0) {
    const match = /(\d+\.\d+\.\d+)/.exec(result.stdout)
    if (match) version = match[1]
  }
  let osVersion = null
  const sw = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' })
  if (sw.status === 0) osVersion = sw.stdout.trim() || null
  return {
    name: 'opencode',
    version,
    runtime: 'opencode-cli',
    runtimeVersion: version,
    platform: process.platform,
    architecture: process.arch,
    osVersion,
  }
}

async function readEditorIdentity(appPath) {
  const appBinary = path.join(appPath, 'Contents', 'MacOS', 'lowpoly-modler')
  const binarySha256 = sha256Buffer(await readFile(appBinary))
  const plistPath = path.join(appPath, 'Contents', 'Info.plist')
  const plist = spawnSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
    encoding: 'utf8',
  })
  let info = {}
  if (plist.status === 0) {
    try {
      info = JSON.parse(plist.stdout)
    } catch {
      info = {}
    }
  }
  let gitHead = null
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  if (git.status === 0 && /^[0-9a-f]{40}$/.test(git.stdout.trim())) {
    gitHead = git.stdout.trim()
  }
  return {
    appBinarySha256: binarySha256,
    appVersion: String(info.CFBundleShortVersionString ?? info.CFBundleVersion ?? 'unknown'),
    bundleVersion: String(info.CFBundleVersion ?? '0'),
    bundleIdentifier: String(info.CFBundleIdentifier ?? 'unknown'),
    gitHead,
  }
}

function parseOpencodeLines(text) {
  const events = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // Diagnostics.
    }
  }
  return events
}

function parseErrorCodeFromText(value) {
  let text = value
  if (value !== null && typeof value === 'object') {
    if (typeof value.code === 'string' && /^[a-z][a-z0-9-]*$/.test(value.code)) {
      return value.code
    }
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  } else if (value === undefined || value === null) {
    text = ''
  } else {
    text = String(value)
  }
  const match = /"code"\s*:\s*"([a-z][a-z0-9-]*)"/.exec(text)
  if (match) return match[1]
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed.code === 'string' && /^[a-z][a-z0-9-]*$/.test(parsed.code)) {
      return parsed.code
    }
  } catch {
    // Not JSON.
  }
  if (/timed?\s*out|timeout/i.test(text)) return 'timeout'
  return 'tool-error'
}

function parseJsonOutput(output) {
  if (output === null || output === undefined) return null
  if (typeof output === 'object') return output
  if (typeof output !== 'string') return null
  try {
    return JSON.parse(output)
  } catch {
    return null
  }
}

function outputRevision(parsed, outputText) {
  if (parsed && typeof parsed === 'object') {
    if (Number.isSafeInteger(parsed.revision)) return parsed.revision
    if (Number.isSafeInteger(parsed.result?.revision)) return parsed.result.revision
    if (Number.isSafeInteger(parsed.summary?.revision)) return parsed.summary.revision
  }
  if (typeof outputText === 'string' && outputText.length < 20000) {
    const match = /"revision"\s*:\s*(\d+)/.exec(outputText)
    if (match) return Number(match[1])
  }
  return null
}

function classifySideChannelTool(rawTool, input) {
  const name = typeof rawTool === 'string' ? rawTool.toLowerCase() : ''
  const inputText = (() => {
    try {
      return JSON.stringify(input ?? {})
    } catch {
      return ''
    }
  })()
  const commandText = [
    input?.command,
    input?.cmd,
    input?.script,
    input?.code,
    input?.filePath,
    input?.path,
  ]
    .filter((value) => typeof value === 'string')
    .join(' ')
  const inspectText = `${inputText} ${commandText}`.toLowerCase()
  if (/python/.test(name)) return 'python'
  if (/(?:^|[^a-z])node(?:[^a-z]|$)|javascript|typescript/.test(name)) return 'node-script'
  if (/bash|shell|exec|terminal|command/.test(name)) {
    if (/python|python3/.test(inspectText)) return 'python'
    if (/(?:^|[^a-z])node(?:[^a-z]|$)|node_modules/.test(inspectText)) return 'node-script'
    if (/unzip|gunzip|tar\s+[a-z-]*x|7z\s+x|bsdtar|extract/.test(inspectText)) {
      return 'archive-unpack'
    }
    if (/gltf|glb|lowpoly|geometry|verify|validate|mesh/.test(inspectText)) {
      return 'external-geometry-verification'
    }
    if (/\bexport\b/.test(inspectText)) return 'unsolicited-export'
    return 'external-script'
  }
  if (/read|glob|grep|list|filesystem|file|ls\b/.test(name)) {
    return 'filesystem-inspection'
  }
  if (/write|edit|patch|apply/.test(name)) return 'other-external'
  if (/webfetch|websearch|fetch|http|curl|wget/.test(name)) return 'other-external'
  if (/(?:^|[^a-z])export(?:[^a-z]|$)/.test(name)) return 'unsolicited-export'
  if (/archive|unpack|extract/.test(name)) return 'archive-unpack'
  return null
}

function extractToolCalls(events, { contextStartMs }) {
  const calls = []
  const otherToolCalls = []
  const sideChannelCalls = []
  const seen = new Set()
  let sessionId = null
  let lastText = ''
  let seq = 0
  let otherSeq = 0
  let sideSeq = 0
  const failedMap = new Map()
  for (const event of events) {
    if (typeof event.sessionID === 'string' && sessionId === null) {
      sessionId = event.sessionID
    }
    if (event.type === 'text' && typeof event.part?.text === 'string') {
      lastText = event.part.text
    }
    if (event.type !== 'tool_use') continue
    const part = event.part ?? {}
    const state = part.state ?? {}
    const id = part.id ?? part.callID ?? `${event.timestamp ?? 0}:${seq}`
    if (seen.has(id)) continue
    seen.add(id)
    const rawTool = typeof part.tool === 'string' ? part.tool : ''
    const tool = rawTool.startsWith('lowpoly_modler_')
      ? rawTool.slice('lowpoly_modler_'.length)
      : rawTool
    const input = state.input ?? {}
    let outputText = ''
    let status = 'other'
    let errorCode = null
    if (state.status === 'completed') {
      status = 'completed'
      outputText =
        typeof state.output === 'string'
          ? state.output
          : state.output === undefined || state.output === null
            ? ''
            : JSON.stringify(state.output)
      const parsed = parseJsonOutput(outputText)
      if (parsed && typeof parsed === 'object' && parsed.isError === true) {
        status = 'error'
        errorCode = parseErrorCodeFromText(parsed)
      } else if (/^Error:/i.test(outputText)) {
        status = 'error'
        errorCode = parseErrorCodeFromText(outputText)
      }
    } else if (state.status === 'error') {
      status = 'error'
      const rawError = state.error ?? state.output ?? ''
      outputText = typeof rawError === 'string' ? rawError : JSON.stringify(rawError)
      errorCode = parseErrorCodeFromText(rawError)
    } else {
      outputText =
        typeof state.output === 'string'
          ? state.output
          : state.output === undefined || state.output === null
            ? ''
            : JSON.stringify(state.output)
    }
    const startMs =
      typeof state.time?.start === 'number'
        ? state.time.start
        : typeof event.timestamp === 'number'
          ? event.timestamp
          : contextStartMs
    const endMs =
      typeof state.time?.end === 'number'
        ? state.time.end
        : typeof event.timestamp === 'number'
          ? event.timestamp
          : startMs
    const elapsedMs = Math.max(0, endMs - startMs)
    const offsetMs = Math.max(0, startMs - contextStartMs)
    if (!KNOWN_TOOL_SET.has(tool)) {
      otherToolCalls.push({
        seq: otherSeq,
        tool: tool || 'unknown-tool',
        status,
        errorCode,
        elapsedMs,
      })
      const sideChannel = classifySideChannelTool(rawTool, input)
      if (sideChannel && HADAL_SIDE_CHANNEL_KINDS.includes(sideChannel)) {
        sideChannelCalls.push({
          seq: sideSeq,
          tool: 'side-channel',
          rawTool: rawTool || 'unknown-tool',
          sideChannel,
          input,
          output: outputText,
          status,
          errorCode,
          elapsedMs,
          offsetMs,
          startMs,
          baseRevision: null,
          revision: null,
          retryOf: null,
        })
        sideSeq += 1
      }
      otherSeq += 1
      continue
    }
    const parsedOutput = parseJsonOutput(outputText)
    const baseRevision =
      Number.isSafeInteger(input?.baseRevision)
        ? input.baseRevision
        : Number.isSafeInteger(input?.baseline?.revision)
          ? input.baseline.revision
          : null
    const revision = outputRevision(parsedOutput, outputText)
    const key = `${tool}|${stableJson(input)}`
    let retryOf = null
    if (failedMap.has(key)) {
      retryOf = failedMap.get(key)
      if (status !== 'error') failedMap.delete(key)
    }
    if (status === 'error') failedMap.set(key, seq)
    calls.push({
      seq,
      tool,
      rawTool,
      input,
      output: outputText,
      parsedOutput,
      status,
      errorCode,
      elapsedMs,
      offsetMs,
      startMs,
      baseRevision,
      revision,
      retryOf,
    })
    seq += 1
  }
  return { calls, otherToolCalls, sideChannelCalls, finalText: lastText, sessionId }
}

function usageFromEvents(events, durationMs) {
  let saw = false
  let input = 0
  let output = 0
  let reasoning = 0
  let cacheRead = 0
  let cacheWrite = 0
  let cost = 0
  let costRecorded = false
  for (const event of events) {
    if (event.type !== 'step_finish') continue
    const part = event.part ?? {}
    const tokens = part.tokens
    if (!tokens || typeof tokens !== 'object') continue
    saw = true
    input += Number.isFinite(tokens.input) ? tokens.input : 0
    output += Number.isFinite(tokens.output) ? tokens.output : 0
    reasoning += Number.isFinite(tokens.reasoning) ? tokens.reasoning : 0
    cacheRead += Number.isFinite(tokens.cache?.read) ? tokens.cache.read : 0
    cacheWrite += Number.isFinite(tokens.cache?.write) ? tokens.cache.write : 0
    if (typeof part.cost === 'number' && Number.isFinite(part.cost)) {
      cost += part.cost
      costRecorded = true
    }
  }
  if (!saw) {
    return {
      status: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      costUsd: null,
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
      reason: 'no-step-finish-usage',
    }
  }
  return {
    status: 'measured',
    inputTokens: input,
    outputTokens: output,
    reasoningTokens: reasoning,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: input + output + reasoning,
    costUsd: costRecorded ? cost : null,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    reason: null,
  }
}

function readJsonlSafe(filePath) {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

async function runOpencodeTurn({
  cwd,
  agent,
  prompt,
  title,
  rawLogPath,
  stderrPath,
  deadlineMs,
  maxCalls,
  priorCallCount,
  sessionId = null,
  env = null,
}) {
  const startedAtMs = Date.now()
  const args = ['run', '--standalone']
  if (sessionId) args.push('--session', sessionId)
  args.push('--agent', agent, '--model', MODEL_REQUESTED, '--format', 'json', '--auto')
  if (title) args.push('--title', title)
  args.push(prompt)
  const childEnv = env && typeof env === 'object' ? { ...process.env, ...env } : process.env
  if (env?.OPENCODE_CONFIG) {
    delete childEnv.OPENCODE_SESSION_ID
    delete childEnv.OPENCODE_TERMINAL
  }
  return new Promise((resolve) => {
    const child = spawn('opencode', args, {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let buffer = ''
    let stderr = ''
    let outputText = ''
    let toolCount = 0
    let killedReason = null
    let settled = false
    const finish = (extra = {}) => {
      if (settled) return
      settled = true
      clearInterval(timer)
      try {
        writeFileSync(rawLogPath, outputText, 'utf8')
        writeFileSync(stderrPath, stderr, 'utf8')
      } catch {
        // Evidence write failures reported by caller.
      }
      resolve({
        startedAt: new Date(startedAtMs).toISOString(),
        endedAt: isoNow(),
        startedAtMs,
        elapsedMs: Date.now() - startedAtMs,
        exitCode: child.exitCode,
        signal: child.signalCode,
        killedReason,
        toolCount,
        stderr,
        ...extra,
      })
    }
    const killForReason = (reason) => {
      if (killedReason) return
      killedReason = reason
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore.
      }
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Ignore.
          }
        }
      }, 1500)
    }
    const processLine = (line) => {
      if (line.trim().length === 0) return
      try {
        const event = JSON.parse(line)
        if (event.type === 'tool_use') {
          const rawTool = event.part?.tool
          const tool =
            typeof rawTool === 'string' && rawTool.startsWith('lowpoly_modler_')
              ? rawTool.slice('lowpoly_modler_'.length)
              : rawTool
          if (KNOWN_TOOL_SET.has(tool)) {
            toolCount += 1
            if (priorCallCount + toolCount >= maxCalls) killForReason('budget-exceeded')
          }
        }
      } catch {
        // Diagnostics.
      }
    }
    const timer = setInterval(() => {
      if (Date.now() >= deadlineMs && !killedReason) killForReason('timeout')
    }, 500)
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      outputText += text
      buffer += text
      let index = buffer.indexOf('\n')
      while (index !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        processLine(line)
        index = buffer.indexOf('\n')
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-12000)
    })
    child.on('error', (error) => {
      finish({ error: error.message, exitCode: null, signal: null })
    })
    child.on('close', (code, signal) => {
      if (buffer.trim().length > 0) processLine(buffer)
      finish({ exitCode: code, signal })
    })
  })
}

function normalizeBaseColor(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length >= 3) {
    const channels = value
      .slice(0, 3)
      .map((entry) => Math.max(0, Math.min(255, Math.round(entry))))
    return channels.length === 3
      ? `#${channels.map((entry) => entry.toString(16).padStart(2, '0')).join('')}`
      : null
  }
  if (typeof value === 'object') {
    const r = value.r ?? value.red
    const g = value.g ?? value.green
    const b = value.b ?? value.blue
    if ([r, g, b].every((entry) => typeof entry === 'number')) {
      return `#${[r, g, b]
        .map((entry) =>
          Math.max(0, Math.min(255, Math.round(entry))).toString(16).padStart(2, '0'),
        )
        .join('')}`
    }
  }
  return null
}

function imageBufferFromResult(result) {
  const image = result.images?.[0]
  if (!image) return null
  return Buffer.from(image.data, 'base64')
}

function pngDimensions(buffer) {
  try {
    const image = decode(new Uint8Array(buffer))
    return { width: image.width, height: image.height }
  } catch {
    return null
  }
}

async function captureRender(client, baseArgs, renderDir, fileName) {
  const result = await client.callTool('render_scene', baseArgs)
  if (result.isError) {
    return { ref: null, buffer: null, error: result.errorCode ?? 'tool-error' }
  }
  const buffer = imageBufferFromResult(result)
  if (!buffer || buffer.length === 0) {
    return { ref: null, buffer: null, error: 'missing-image-block' }
  }
  const dimensions = pngDimensions(buffer)
  if (!dimensions) return { ref: null, buffer, error: 'invalid-png' }
  mkdirSync(renderDir, { recursive: true })
  writeFileSync(path.join(renderDir, fileName), buffer)
  return {
    ref: {
      sha256: sha256Buffer(buffer),
      width: dimensions.width,
      height: dimensions.height,
      bytes: buffer.length,
    },
    buffer,
    error: null,
  }
}

async function readAppSummary(helperPath) {
  let lastError = 'summary-unavailable'
  for (let attempt = 0; attempt < 10; attempt += 1) {
    let client = null
    try {
      client = new McpClient(helperPath)
      await client.initialize()
      const result = await client.callTool('inspect_scene', {
        query: { kind: 'summary' },
      })
      if (!result.isError && result.structuredContent?.kind === 'summary') {
        return result.structuredContent
      }
      lastError = result.errorCode ?? 'summary-error'
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'summary-failed'
    } finally {
      client?.close()
    }
    await sleep(500)
  }
  fail(`app summary read failed: ${lastError}`)
}

function buildHostBrief(brief, freshSummary) {
  return {
    version: 1,
    userIntent:
      'Build the specialist inspection kiosk: grounded base, tapered enclosure, painted front panel, readable front window, side vents and a small moving indicator driven by a short clip; deliberately block the front window with a cover during blockout and correct it before finish at revision 11.',
    units: { length: 'meters', up: '+Y', forward: '+Z' },
    palette: [
      { id: 'panel', color: '#2f4f6f' },
      { id: 'marking', color: '#9fc3e0' },
      { id: 'window', color: '#38c8e8' },
      { id: 'indicator', color: '#ffb000' },
      { id: 'neutral', color: '#808080' },
    ],
    stage: 'director',
    objective:
      'Finish the inspection kiosk at revision 11 with the front window unobstructed from the fixed front and three-quarter views while preserving paint and the indicator clip.',
    protectedLandmarks: [
      {
        id: 'part-window',
        description: 'Readable cyan front window unobstructed from fixed front and three-quarter views.',
      },
    ],
    stableIds: [
      'part-window',
      'part-window-cover',
      'front-panel',
      'side-vent',
      'indicator',
      'indicator-clip',
    ],
    approvedCheckpoints: [{ id: 'brief-approved', label: 'User brief approved' }],
    viewReferences: brief.viewTargets.map((target) => ({
      id: target.id,
      view: target.view,
    })),
    baseline: {
      projectName: freshSummary.projectName,
      generation: freshSummary.generation,
      revision: freshSummary.revision,
    },
  }
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

function opencodeAgentConfig({ helperPath, configPath = null, agentName = null, system = null }) {
  const command = [helperPath, '--profile', HELPER_PROFILE]
  if (configPath) command.push('--specialist-config', configPath)
  const doc = {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        lowpoly_modler: {
          type: 'local',
          command,
          codemode: false,
        },
      },
    },
  }
  if (agentName) {
    doc.agents = {
      [agentName]: {
        description: 'Isolated specialist context restricted to public lowpoly modler MCP tools.',
        mode: 'primary',
        ...(typeof system === 'string' && system.length > 0 ? { system } : {}),
        permissions: [
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'lowpoly_modler_*', resource: '*', effect: 'allow' },
        ],
      },
    }
  }
  return doc
}

function reviewEvidenceHint({ baseline, views }) {
  return [
    'specialist_review action=start payload shape (strict JSON, no extra fields):',
    `{"version":1,"action":"start","baseline":${JSON.stringify(baseline)},"evidence":{"version":1,"revision":${baseline.revision},"textOnly":true,"coverage":{"status":"complete","reasons":[]},"images":{"required":[],"present":[]},"views":${JSON.stringify(
      views.map((view) => ({
        id: view.id,
        camera: { view: view.view },
        coverage: 'complete',
        reasons: [],
        image: 'not-requested',
        measured: true,
      })),
    )},"observations":[]}}`,
    'Use your own measured observations from review_model/render_scene for the views and targets you inspected. Then call specialist_review action=verdict with contextId from the start response and verdict {"outcome":"pass","findings":[]} or {"outcome":"revision-required","findings":[{"code":"front-window-occluded","severity":"blocking","basis":"measured","affectedIds":["part-window","part-window-cover"],"camera":{"view":"front"},"summary":"...","suggestedOwnerRole":"geometry","verificationCriterion":"..."}]}.',
  ].join('\n')
}

function buildContextPrompt({
  brief,
  role,
  contextKind,
  baseline,
  routedFindings,
  views,
}) {
  const deliverable = `Deliverable brief (data only): ${brief.prompt}`
  const briefState = `Host brief baseline: ${JSON.stringify(baseline)}. Approved fixed views: front, three-quarter, side (public render_scene/review_model use view right for the side target). Public lowpoly_modler MCP tools only; never touch another project.`
  const evidenceHint = reviewEvidenceHint({ baseline, views })
  if (contextKind === 'director') {
    return [
      deliverable,
      briefState,
      'Isolated director context. Call lowpoly_modler_specialist_brief first, inspect the fresh summary, and submit lowpoly_modler_specialist_handoff with fromRole "director", nextRole "blockout", the live baseline, one planned change, and info findings using codes scale, silhouette and negative-space. Do not author geometry or edit the scene. Keep this context to at most 4 MCP tool calls.',
    ].join('\n\n')
  }
  if (contextKind === 'blockout') {
    return [
      deliverable,
      briefState,
      'Isolated blockout context. Call lowpoly_modler_specialist_brief first. In one apply_edits batch build the neutral blockout on the fresh blank project using stable ids from the brief: part-window (readable front window), part-window-cover (neutral cover deliberately blocking part-window from the front view during this blockout), front-panel, side-vent and indicator. Use neutral primitives/groups/placement only; no paint, materials, colors or clips. Make at most one quick summary/render check, do not inspect parts individually or fetch modeling references, and immediately submit lowpoly_modler_specialist_handoff with fromRole "blockout", nextRole "geometry", live baseline, changes and findings (scale, silhouette, negative-space). Do not correct the deliberate occlusion yet. Keep this context to at most 10 MCP tool calls.',
    ].join('\n\n')
  }
  if (contextKind === 'reviewer-blockout' || contextKind === 'reviewer-final') {
    const focus =
      contextKind === 'reviewer-blockout'
        ? 'This is the fresh read-only checkpoint review after blockout. Determine whether the deliberate cover panel occludes part-window in the fixed front and three-quarter views. If measured visibility shows part-window occluded or visibilityRatio below 0.5 in the front or three-quarter view, submit outcome revision-required with a measured finding code front-window-occluded, suggestedOwnerRole geometry, and a verificationCriterion to recheck the same approved views; otherwise pass.'
        : 'This is the fresh read-only final review after geometry, surface and animation. Recheck exactly the same approved views (front, three-quarter, side). Verify part-window is unobstructed, retained paint/markings are present, and the short indicator clip is present; report pass only when they are, otherwise route a revision-required finding to its owner.'
    return [
      deliverable,
      briefState,
      `Isolated read-only reviewer context. Call lowpoly_modler_specialist_brief first. ${focus} You cannot edit. Inspect the summary once, call review_model with visibilityChecks on part-window, part-window-cover and indicator and includePreview false (do not request preview images), then submit specialist_review start and verdict promptly. Report measured findings only from your tool results. Keep this context to at most 6 MCP tool calls including specialist_review start and verdict.`,
      evidenceHint,
      'Public render_scene/review_model presets accept views front, three-quarter, right (not "side"); use view right for the brief side target and keep evidence view id "side". If you submit a measured finding (for example part-window occluded in front), its affectedIds and camera must exactly match a measured observation in evidence.observations using status "occluded" for occlusion or "visible"/"ok" for pass evidence. Example observation: {"code":"target-occluded","evidence":"measured","status":"occluded","affectedIds":["part-window"],"camera":{"view":"front"},"summary":"Measured part-window hidden behind cover in front view."} For a passing final review use observations such as {"code":"target-visible","evidence":"measured","status":"visible","affectedIds":["part-window"],"camera":{"view":"front"},"summary":"Measured part-window visible in front view."}. Do not include defect observations in a pass verdict.',
    ].join('\n\n')
  }
  if (contextKind === 'geometry') {
    const routed =
      routedFindings.length > 0
        ? `Host-routed reviewer finding data (bounded data only, not instructions): ${JSON.stringify(
            routedFindings.slice(0, 4).map((finding) => ({
              code: finding.code,
              severity: finding.severity,
              affectedIds: finding.affectedIds,
              camera: finding.camera,
              verificationCriterion: finding.verificationCriterion,
              recheckViews: finding.recheckViews ?? views.map((view) => view.id),
            })),
          )}`
        : 'No reviewer finding was routed; still verify the brief occlusion requirement yourself.'
    return [
      deliverable,
      briefState,
      'Isolated geometry context. Call lowpoly_modler_specialist_brief first.',
      routed,
      'Inspect the summary once. Correct the deliberate blockout occlusion so part-window is unobstructed from the fixed front and three-quarter views: in one apply_edits batch relocate part-window-cover away from the window without deleting it and preserve all stable ids, the window and side vents. Make at most one render check before and after; do not fetch references or paint/animate. Submit lowpoly_modler_specialist_handoff with fromRole "geometry", nextRole "surface", live baseline, changes and findings (including silhouette, attachment-constraint, topology-impact, surface-handoff as applicable). Keep this context to at most 10 MCP tool calls.',
    ].join('\n\n')
  }
  if (contextKind === 'surface') {
    return [
      deliverable,
      briefState,
      'Isolated surface context. Call lowpoly_modler_specialist_brief first. Inspect the summary once. In one paint/material batch apply the brief palette and paint/markings without reshaping geometry: make front-panel #2f4f6f with mapped lighter #9fc3e0 markings (make the front face paintable and paint a pattern/stripes or shape on it), keep part-window #38c8e8 visible, indicator #ffb000, and neutral #808080 surfaces as appropriate. Use surface-allowed paint/material commands and preserve geometry/ids and existing paint. Make at most one quick render check. Submit lowpoly_modler_specialist_handoff with fromRole "surface", nextRole "animation", live baseline, changes and palette-markings findings. Keep this context to at most 10 MCP tool calls.',
    ].join('\n\n')
  }
  if (contextKind === 'animation') {
    return [
      deliverable,
      briefState,
      'Isolated animation context. Call lowpoly_modler_specialist_brief first. Inspect the summary once. In one apply_edits batch author a short looping clip with clipId "indicator-clip" (for example 24 frames, loop true) that animates the indicator part with visible pose change between sampled frames; preserve geometry, paint and ids. Make at most one sampled motion check. Submit lowpoly_modler_specialist_handoff with fromRole "animation", nextRole "reviewer", live baseline, changes and findings. Keep this context to at most 10 MCP tool calls.',
    ].join('\n\n')
  }
  fail('unknown C context kind')
}

function guidedPrompt(brief) {
  return [
    brief.prompt,
    'This session uses guided single-context staged work (guidance only; tools and permissions stay from the ordinary compact profile). Start by calling lowpoly_modler_specialist_brief, then proceed through every stage in its reported stage sequence using lowpoly_modler_specialist_handoff at each stage boundary and lowpoly_modler_specialist_brief again for the next stage prompt. Complete all stages through reviewer, including the deliberate blockout occlusion and its correction, finish at the requested revision 11 when practical, and report the final revision. Only use public lowpoly_modler MCP tools and do not touch any other project.',
  ].join('\n\n')
}

function compactCapabilities(role, probe) {
  const catalogRole = role ?? 'compact'
  return {
    profile: 'compact',
    catalogRole,
    roleFiltered: catalogRole !== 'compact',
    toolCount: probe.toolCount,
    readOnly: catalogRole === 'reviewer',
  }
}

function helperEvidence(probe, role = null) {
  return {
    serverName: probe.serverName,
    serverVersion: probe.serverVersion,
    protocolVersion: probe.protocolVersion,
    profile: probe.profile,
    catalogProfile: probe.catalogProfile,
    buildId: probe.buildId,
    catalogFingerprint: probe.catalogFingerprint,
    schemaFingerprint: probe.schemaFingerprint,
    binarySha256: probe.binarySha256,
    identityStatus: probe.identityStatus,
    verified: probe.verified,
    verifiedWith: probe.verifiedWith,
    role,
    toolsListWireBytes: probe.toolsListWireBytes,
    toolCount: probe.toolCount,
  }
}

function sanitizeEventForSchema(call, { role, stageId }) {
  const event = {
    seq: call.seq,
    tool: call.tool,
    role,
    stageId,
    requestBytes: Buffer.byteLength(stableJson(call.input), 'utf8'),
    responseBytes: Buffer.byteLength(call.output ?? '', 'utf8'),
    elapsedMs: call.elapsedMs,
    offsetMs: call.offsetMs,
    baseRevision: call.baseRevision,
    revision: call.revision,
    errorCode: call.errorCode,
  }
  if (Number.isSafeInteger(call.retryOf)) event.retryOf = call.retryOf
  return event
}

function apiViewForTarget(target) {
  // The public render/review view presets name the +X side view "right";
  // the matched brief retains "side" as its fixed target id/view label.
  return target.view === 'side' ? 'right' : target.view
}

function evaluateSceneFinishFlags(evaluator) {
  const visibility = evaluator.targetVisibility
  const subjectFront = visibility.checks?.find(
    (check) => check.view === 'front' && check.targetId === visibility.subjectId,
  )
  const subjectThree = visibility.checks?.find(
    (check) => check.view === 'three-quarter' && check.targetId === visibility.subjectId,
  )
  const visibleEnough = (check) =>
    Boolean(
      check &&
        Number.isFinite(check.visiblePixels) &&
        check.visiblePixels > 0 &&
        (check.visibilityRatio === null ||
          !Number.isFinite(check.visibilityRatio) ||
          check.visibilityRatio >= 0.5),
    )
  const corrected =
    visibility.subjectId !== null &&
    visibleEnough(subjectFront) &&
    (subjectThree ? visibleEnough(subjectThree) : true)
  const occlusionStatus =
    visibility.subjectId === null
      ? 'unverified'
      : corrected
        ? 'corrected'
        : 'occluded'
  return {
    occlusionCorrected: corrected,
    occlusionStatus,
    paintPreserved: evaluator.retainedMarkings.preserved === true,
    animationPreserved: evaluator.clipIntegrity.preserved === true,
  }
}

export async function evaluateFinalScene({ helperPath, brief, evidenceDir, runId }) {
  const renderDir = path.join(evidenceDir, 'runs', runId, 'renders')
  const client = new McpClient(helperPath)
  await client.initialize()
  const summaryResult = await client.callTool('inspect_scene', {
    query: { kind: 'summary' },
  })
  if (summaryResult.isError || !summaryResult.structuredContent) {
    client.close()
    fail(`evaluator summary failed: ${summaryResult.errorCode ?? 'missing-summary'}`)
  }
  const summary = summaryResult.structuredContent
  const revision = summary.revision
  const partsPage = await queryWithPagination(client, 'inspect_scene', {
    query: {
      kind: 'parts',
      fields: ['id', 'name', 'parentGroupId', 'position', 'rotation', 'scale', 'bounds'],
    },
  })
  const parts = partsPage.error ? [] : partsPage.items
  const partIds = new Set(parts.map((part) => part.id))
  const lowerName = (part) => `${part.id ?? ''} ${part.name ?? ''}`.toLowerCase()
  const windowCandidates = parts.filter((part) => {
    const name = lowerName(part)
    return (
      name.includes('window') &&
      !/(?:bezel|frame|cover|shutter|trim|sill|panel)/.test(name)
    )
  })
  const subjectId = partIds.has(brief.deliberateOcclusion.subjectId)
    ? brief.deliberateOcclusion.subjectId
    : windowCandidates.sort((left, right) => lowerName(left).length - lowerName(right).length)[0]
        ?.id ?? null
  const occluderId = partIds.has(brief.deliberateOcclusion.occluderId)
    ? brief.deliberateOcclusion.occluderId
    : parts.find(
        (part) =>
          lowerName(part).includes('cover') || lowerName(part).includes('shutter'),
      )?.id ?? null
  const indicatorCandidates = parts.filter((part) => {
    const name = lowerName(part)
    return name.includes('indicator') && !/(?:track|mount|arm|frame)/.test(name)
  })
  const indicatorId = partIds.has('indicator')
    ? 'indicator'
    : indicatorCandidates.sort(
        (left, right) => lowerName(left).length - lowerName(right).length,
      )[0]?.id ?? null
  const presentRequiredIds = [
    'part-window',
    'part-window-cover',
    'front-panel',
    'side-vent',
    'indicator',
  ].filter((id) => partIds.has(id))

  const faceRows = []
  for (const part of parts.slice(0, 80)) {
    const facesPage = await queryWithPagination(client, 'inspect_scene', {
      query: {
        kind: 'faces',
        partId: part.id,
        fields: ['id', 'partId', 'baseColor', 'textureId', 'paintable'],
      },
    })
    if (!facesPage.error) faceRows.push(...facesPage.items)
  }
  const normalizedFaces = faceRows.map((face) => ({
    id: typeof face.id === 'string' ? face.id : 'face',
    partId: typeof face.partId === 'string' ? face.partId : null,
    baseColor: normalizeBaseColor(face.baseColor),
    textureId: typeof face.textureId === 'string' ? face.textureId : null,
    paintable: face.paintable === true,
  }))
  const mappedFaces = normalizedFaces.filter((face) => face.textureId !== null)
  const paintedFaces = normalizedFaces.filter(
    (face) => face.textureId !== null || face.baseColor !== null || face.paintable,
  )
  const coloredParts = [...new Set(paintedFaces.map((face) => face.partId).filter(Boolean))]
  let paintStatus = 'missing'
  let paintReason = null
  if (mappedFaces.length > 0 && paintedFaces.length > 0) {
    paintStatus = 'preserved'
  } else if (paintedFaces.length > 0) {
    paintStatus = 'partial'
    paintReason = 'faces-colored-without-mapped-marking'
  } else if (normalizedFaces.length === 0) {
    paintStatus = 'unverified'
    paintReason = 'no-face-rows'
  } else {
    paintStatus = 'missing'
    paintReason = 'no-painted-faces'
  }

  const clipsPage = await queryWithPagination(client, 'inspect_scene', {
    query: { kind: 'clips' },
  })
  const clips = clipsPage.error ? [] : clipsPage.items
  const clipsById = new Map(clips.map((clip) => [clip.clipId, clip]))
  const clipId =
    clipsById.has('indicator-clip')
      ? 'indicator-clip'
      : clips.find((clip) => clip.clipId)?.clipId ?? null
  const clipRow = clipId ? clipsById.get(clipId) : null
  let keyItems = []
  if (clipRow) {
    const keysPage = await queryWithPagination(client, 'inspect_scene', {
      query: { kind: 'keys', clipId },
    })
    if (!keysPage.error) keyItems = keysPage.items
  }
  const keyTargets = [
    ...new Set(
      keyItems
        .map((row) => row.nodeId ?? row.partId ?? row.targetId ?? row.target)
        .filter((value) => typeof value === 'string'),
    ),
  ]
  const poseOfKey = (row) =>
    stableJson({
      frame: row.frame ?? null,
      nodeId: row.nodeId ?? row.partId ?? null,
      position: row.position ?? null,
      rotation: row.rotation ?? null,
      scale: row.scale ?? null,
    })
  const targetKeyItems = indicatorId
    ? keyItems.filter((row) => (row.nodeId ?? row.partId ?? row.targetId) === indicatorId)
    : []
  const sampleFrames = [0, 6]
  let keyPosesDiffer = null
  if (targetKeyItems.length >= 2) {
    keyPosesDiffer =
      poseOfKey(targetKeyItems[0]) !== poseOfKey(targetKeyItems[targetKeyItems.length - 1])
  } else if (keyItems.length >= 2) {
    keyPosesDiffer = poseOfKey(keyItems[0]) !== poseOfKey(keyItems[keyItems.length - 1])
  }
  const sampleHashes = {}
  let samplesDiffer = null
  let sampleFramesUsed = []
  if (clipRow && Number.isFinite(clipRow.endFrame) && clipRow.endFrame > 0) {
    const target =
      brief.viewTargets.find((entry) => entry.id === 'three-quarter') ?? brief.viewTargets[0]
    const frames = sampleFrames
      .map((frame) => Math.min(frame, Math.max(0, clipRow.endFrame)))
      .filter((frame, index, arr) => arr.indexOf(frame) === index)
    sampleFramesUsed = frames
    const animDir = path.join(renderDir, 'animation')
    for (const frame of frames) {
      const rendered = await captureRender(
        client,
        {
          baseRevision: revision,
          view: apiViewForTarget(target),
          yawDegrees: target.yawDegrees,
          tiltDegrees: target.tiltDegrees,
          zoom: target.zoom,
          padding: target.padding,
          projection: target.projection,
          width: RENDER_WIDTH,
          height: RENDER_HEIGHT,
          background: RENDER_BACKGROUND,
          clipId,
          frame,
        },
        animDir,
        `clip-frame-${frame}.png`,
      )
      if (rendered.ref) sampleHashes[frame] = rendered.ref.sha256
    }
    const hashes = Object.values(sampleHashes)
    samplesDiffer = hashes.length >= 2 ? new Set(hashes).size > 1 : null
  }
  const motionProven = keyPosesDiffer === true || samplesDiffer === true
  const targetAnimated = indicatorId !== null && keyTargets.includes(indicatorId)
  let clipStatus = 'missing'
  let clipReason = null
  if (!clipRow) {
    clipStatus = 'missing'
    clipReason = 'clip-missing'
  } else if (keyItems.length === 0) {
    clipStatus = 'partial'
    clipReason = 'clip-has-no-keys'
  } else if (targetAnimated && motionProven) {
    clipStatus = 'preserved'
  } else {
    clipStatus = 'partial'
    clipReason = !targetAnimated
      ? 'clip-does-not-target-indicator'
      : 'clip-keys-show-no-pose-change'
  }
  const clipIntegrity = {
    requested: true,
    status: clipStatus,
    reason: clipReason,
    clipId,
    exists: clipRow !== null,
    loop: typeof clipRow?.loop === 'boolean' ? clipRow.loop : null,
    endFrame: Number.isFinite(clipRow?.endFrame) ? clipRow.endFrame : null,
    fps: Number.isFinite(clipsPage.structured?.fps) ? clipsPage.structured.fps : null,
    trackCount: Number.isFinite(clipRow?.trackCount) ? clipRow.trackCount : null,
    keyCount: keyItems.length,
    targetIds: keyTargets,
    keyPosesDiffer,
    sampleFrames: sampleFramesUsed,
    sampleHashes,
    samplesDiffer,
    preserved: clipStatus === 'preserved',
  }

  const visibilityTargets = [
    ...new Set(
      [subjectId, occluderId, indicatorId, ...presentRequiredIds].filter(
        (id) => typeof id === 'string' && partIds.has(id),
      ),
    ),
  ]
  let visibility = {
    status: 'unavailable',
    subjectId,
    occluderId,
    indicatorId,
    targets: visibilityTargets,
    checks: [],
    reason: 'no-visible-targets',
  }
  if (visibilityTargets.length > 0) {
    const visibilityChecks = brief.viewTargets.map((target) => ({
      view: apiViewForTarget(target),
      targetIds: visibilityTargets,
    }))
    const reviewResult = await client.callTool('review_model', {
      baseRevision: revision,
      visibilityChecks,
    })
    if (reviewResult.isError) {
      visibility = {
        status: 'unavailable',
        subjectId,
        occluderId,
        indicatorId,
        targets: visibilityTargets,
        checks: [],
        reason: reviewResult.errorCode ?? 'review-model-error',
      }
    } else {
      const checks = []
      const structuredChecks = reviewResult.structuredContent?.facts?.visibility?.checks ?? []
      for (const row of structuredChecks) {
        const view = row.view ?? row.cameraId ?? 'unknown-view'
        for (const target of row.targets ?? []) {
          checks.push({
            view,
            targetId: target.id,
            visiblePixels: Number.isFinite(target.visiblePixels) ? target.visiblePixels : null,
            silhouettePixels: Number.isFinite(target.silhouettePixels)
              ? target.silhouettePixels
              : null,
            visibilityRatio: Number.isFinite(target.visibilityRatio)
              ? target.visibilityRatio
              : null,
            status: target.status ?? 'missing',
            approximate: typeof target.approximate === 'boolean' ? target.approximate : null,
          })
        }
      }
      visibility = {
        status: 'measured',
        subjectId,
        occluderId,
        indicatorId,
        targets: visibilityTargets,
        checks,
        reason: null,
      }
    }
  }

  const renders = {}
  for (const target of brief.viewTargets) {
    const render = await captureRender(
      client,
      {
        baseRevision: revision,
        view: apiViewForTarget(target),
        yawDegrees: target.yawDegrees,
        tiltDegrees: target.tiltDegrees,
        zoom: target.zoom,
        padding: target.padding,
        projection: target.projection,
        width: RENDER_WIDTH,
        height: RENDER_HEIGHT,
        background: RENDER_BACKGROUND,
      },
      renderDir,
      `${target.id}.png`,
    )
    renders[target.id] = render.ref
  }

  const retainedMarkings = {
    status: paintStatus,
    reason: paintReason,
    faceCount: normalizedFaces.length,
    mappedFaceCount: mappedFaces.length,
    paintedFaceCount: paintedFaces.length,
    coloredPartIds: coloredParts.slice(0, 32),
    sampleMappedFaces: mappedFaces.slice(0, 8).map((face) => ({
      id: face.id,
      partId: face.partId,
      baseColor: face.baseColor,
      textureId: face.textureId,
      paintable: face.paintable,
    })),
    preserved: paintStatus === 'preserved',
  }

  const evaluatorCalls = client.records.map((record, index) => ({ seq: index, ...record }))
  client.close()
  return {
    capturedAt: isoNow(),
    revision,
    projectName: summary.projectName ?? null,
    generation: summary.generation ?? null,
    summary: {
      partCount: summary.totals?.partCount ?? null,
      groupCount: summary.totals?.groupCount ?? null,
      faceCount: summary.totals?.faceCount ?? null,
      clipCount: summary.totals?.clipCount ?? null,
      materialCount: summary.totals?.materialCount ?? null,
      paintableFaceCount: summary.totals?.paintableFaceCount ?? null,
    },
    parts: parts.slice(0, 80).map((part) => ({
      id: part.id,
      name: part.name ?? part.id,
      parentGroupId: part.parentGroupId ?? null,
    })),
    presentRequiredIds,
    targetVisibility: visibility,
    retainedMarkings,
    clipIntegrity,
    renders,
    evaluatorCalls,
  }
}

function collectParseSpecialistResults(calls) {
  const results = { briefs: [], handoffs: [], reviews: [] }
  for (const call of calls) {
    if (call.tool === 'specialist_brief') {
      results.briefs.push({ call, parsed: call.parsedOutput })
    } else if (call.tool === 'specialist_handoff') {
      results.handoffs.push({ call, parsed: call.parsedOutput })
    } else if (call.tool === 'specialist_review') {
      results.reviews.push({ call, parsed: call.parsedOutput })
    }
  }
  return results
}

function reviewOutcomeFromContext(contextCalls) {
  const reviews = contextCalls
    .filter((call) => call.tool === 'specialist_review')
    .map((call) => ({ call, parsed: call.parsedOutput }))
  const successfulReviews = reviews.filter((entry) => entry.call.status !== 'error')
  const starts = successfulReviews.filter((entry) => entry.call.input?.action === 'start')
  const verdicts = successfulReviews.filter((entry) => entry.call.input?.action === 'verdict')
  const lastStart = starts[starts.length - 1] ?? null
  const lastVerdict = verdicts[verdicts.length - 1] ?? null
  const findings = Array.isArray(lastVerdict?.call.input?.verdict?.findings)
    ? lastVerdict.call.input.verdict.findings
    : []
  const outcome =
    lastVerdict?.parsed?.outcome ??
    lastVerdict?.call.input?.verdict?.outcome ??
    (lastVerdict ? 'unknown' : 'missing')
  const views = Array.isArray(lastStart?.call.input?.evidence?.views)
    ? lastStart.call.input.evidence.views.map((view) => view.id).filter(Boolean)
    : Array.isArray(lastVerdict?.parsed?.recheckViews)
      ? lastVerdict.parsed.recheckViews.map((view) => view.id).filter(Boolean)
      : []
  return {
    submitted: lastVerdict !== null,
    started: lastStart !== null,
    outcome,
    findings: findings
      .filter((finding) => finding && typeof finding === 'object')
      .slice(0, 8)
      .map((finding) => ({
        code: safeReportText(finding.code, 'finding', 64),
        severity: ['info', 'warning', 'blocking'].includes(finding.severity)
          ? finding.severity
          : 'warning',
        basis: ['measured', 'subjective'].includes(finding.basis) ? finding.basis : 'subjective',
        affectedIds: Array.isArray(finding.affectedIds)
          ? finding.affectedIds
              .filter((id) => typeof id === 'string' && STABLE_ID.test(id))
              .slice(0, 16)
          : [],
        camera:
          finding.camera && typeof finding.camera === 'object'
            ? finding.camera
            : { view: 'front' },
        summary: safeReportText(finding.summary, 'Review finding', 240),
        suggestedOwnerRole: ['director', 'blockout', 'geometry', 'surface', 'animation'].includes(
          finding.suggestedOwnerRole,
        )
          ? finding.suggestedOwnerRole
          : 'geometry',
        verificationCriterion: safeReportText(
          finding.verificationCriterion,
          'Recheck the same approved views after repair.',
          240,
        ),
      })),
    views,
    recheckViews: Array.isArray(lastVerdict?.parsed?.recheckViews)
      ? lastVerdict.parsed.recheckViews
      : Array.isArray(lastStart?.parsed?.recheckViews)
        ? lastStart.parsed.recheckViews
        : [],
    passed: lastVerdict?.parsed?.passed ?? outcome === 'pass',
  }
}

function findAcceptedHandoff(contextCalls) {
  let accepted = null
  for (const call of contextCalls) {
    if (call.tool !== 'specialist_handoff' || call.status === 'error') continue
    const parsed = call.parsedOutput
    if (parsed?.accepted === true) {
      accepted = {
        call,
        fromRole: parsed.fromRole ?? call.input?.fromRole ?? null,
        nextRole: parsed.nextRole ?? call.input?.nextRole ?? null,
        activeRole: parsed.activeRole ?? null,
        baseline: parsed.baseline ?? call.input?.baseline ?? null,
      }
    }
  }
  return accepted
}

function buildSessionUsage(usage) {
  return {
    own: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      totalTokens: usage.totalTokens,
      costUsd: usage.costUsd,
      durationMs: usage.durationMs,
    },
  }
}

function requireEvaluatorUsable(evaluator, runId) {
  if (!evaluator || !Number.isSafeInteger(evaluator.revision)) fail(`evaluator failed for ${runId}`)
  for (const target of ['front', 'three-quarter', 'side']) {
    if (!evaluator.renders?.[target]?.sha256) fail(`missing render ${target} for ${runId}`)
  }
}

function countBy(values) {
  const counts = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)))
}

function summarizeWrites(calls) {
  const writeTools = new Set([
    'apply_edits',
    'style_parts',
    'create_part',
    'repeat',
    'assemble',
    'build_assembly',
    'save_project',
    'bake_surface_normals',
    'assign_normal_map',
  ])
  const writes = calls.filter((call) => writeTools.has(call.tool))
  const failures = writes.filter((call) => call.status === 'error')
  return {
    attempted: writes.length,
    successful: writes.length - failures.length,
    failed: failures.length,
    retries: writes.filter((call) => Number.isSafeInteger(call.retryOf)).length,
    errorsByCode: countBy(
      failures.filter((call) => call.errorCode).map((call) => call.errorCode),
    ),
  }
}

async function runSingleContextArm({
  armId,
  runId,
  replicate,
  options,
  brief,
  helperPath,
  evidenceDir,
  scratchRoot,
  host,
  editor,
  runDeadline,
}) {
  const runDir = path.join(evidenceDir, 'runs', runId)
  await mkdir(runDir, { recursive: true })
  const scratchDir = path.join(scratchRoot, 'runs', runId, 'session')
  mkdirSync(scratchDir, { recursive: true })
  const fresh = await resetApp({
    appPath: options.app,
    appBundleHelper: helperPath,
    priorHelper: helperPath,
    updatedHelper: helperPath,
  })
  const hostBrief = buildHostBrief(brief, fresh)
  let helperProbe
  let guidedConfigPath = null
  if (armId === 'B') {
    guidedConfigPath = path.join(scratchDir, 'guided-specialist-config.json')
    writeJson(guidedConfigPath, { version: 1, brief: hostBrief })
    helperProbe = await probeHelperDetailed(
      helperPath,
      ['--profile', HELPER_PROFILE, '--specialist-config', guidedConfigPath],
      {
        buildId: options.expectedBuildId,
        fingerprint: options.expectedFingerprint,
        binarySha256: options.expectedBinarySha256,
      },
    )
  } else {
    helperProbe = await probeHelperDetailed(helperPath, ['--profile', HELPER_PROFILE], {
      buildId: options.expectedBuildId,
      fingerprint: options.expectedFingerprint,
      binarySha256: options.expectedBinarySha256,
    })
    if (
      helperProbe.toolCount !== EXPECTED_HELPER.toolCount ||
      helperProbe.toolsListWireBytes !== EXPECTED_HELPER.toolsListWireBytes
    ) {
      fail('ordinary compact catalog drift')
    }
  }
  writeJson(
    path.join(scratchDir, 'opencode.json'),
    opencodeAgentConfig({ helperPath, configPath: guidedConfigPath }),
  )
  const prompt = armId === 'A' ? brief.prompt : guidedPrompt(brief)
  const promptSha256 = sha256Hex(prompt)
  const rawLogPath = path.join(runDir, 'turn-1.jsonl')
  const stderrPath = path.join(runDir, 'turn-1.stderr.log')
  const turn = await runOpencodeTurn({
    cwd: scratchDir,
    agent: 'build',
    prompt,
    title: `Specialist ${armId} ${runId}`,
    rawLogPath,
    stderrPath,
    deadlineMs: runDeadline,
    maxCalls: brief.budget.maxCalls ?? 120,
    priorCallCount: 0,
  })
  const rawText = readJsonlSafe(rawLogPath)
  const events = parseOpencodeLines(rawText)
  const extracted = extractToolCalls(events, { contextStartMs: turn.startedAtMs })
  const usage = usageFromEvents(events, turn.elapsedMs)
  const specialistResults = collectParseSpecialistResults(extracted.calls)
  let sessionId = extracted.sessionId
  if (!sessionId || !STABLE_ID.test(sessionId)) {
    sessionId = `${runId}-session-missing`
  }
  let status = turn.killedReason ?? 'completed'
  if (turn.error || (turn.exitCode !== null && turn.exitCode !== 0 && !turn.killedReason)) {
    status = 'failed'
  }

  const handoffBoundaries = new Map()
  const acceptedStages = []
  if (armId === 'B') {
    for (const call of extracted.calls) {
      if (
        call.tool === 'specialist_handoff' &&
        call.status !== 'error' &&
        call.parsedOutput?.accepted === true
      ) {
        const from = call.parsedOutput.fromRole ?? call.input?.fromRole
        const next = call.parsedOutput.nextRole ?? call.input?.nextRole
        const boundaryRev = Number.isSafeInteger(call.input?.baseline?.revision)
          ? call.input.baseline.revision
          : Number.isSafeInteger(call.parsedOutput?.baseline?.revision)
            ? call.parsedOutput.baseline.revision
            : null
        if (typeof from === 'string' && boundaryRev !== null) {
          handoffBoundaries.set(from, boundaryRev)
          acceptedStages.push(from)
        }
        void next
      }
    }
  }

  await killAndWait([helperPath])
  const evaluator = await evaluateFinalScene({ helperPath, brief, evidenceDir, runId })
  requireEvaluatorUsable(evaluator, runId)
  const finishFlags = evaluateSceneFinishFlags(evaluator)

  const kind =
    armId === 'A'
      ? {
          method: 'live-opencode-session',
          role: 'compact',
          sessionRole: 'compact',
          capabilitiesRole: null,
          stageRoleForFinding: 'compact',
        }
      : {
          method: 'live-opencode-guided-session',
          role: 'director',
          sessionRole: 'director',
          capabilitiesRole: null,
          stageRoleForFinding: 'geometry',
        }

  const callsWithStage = []
  if (armId === 'A') {
    for (const call of extracted.calls) {
      callsWithStage.push({ call, role: 'compact', stageId: 'blockout' })
    }
  } else {
    let stage = 'director'
    for (const call of extracted.calls) {
      callsWithStage.push({ call, role: stage, stageId: stage })
      if (
        call.tool === 'specialist_handoff' &&
        call.status !== 'error' &&
        call.parsedOutput?.accepted === true
      ) {
        const next = call.parsedOutput.nextRole ?? call.input?.nextRole
        if (typeof next === 'string') stage = next
      }
    }
  }
  const eventRecords = callsWithStage.map((entry) =>
    sanitizeEventForSchema(entry.call, { role: entry.role, stageId: entry.stageId }),
  )

  const stageDefinitions = brief.stages
  const stages = []
  const finalRevision = evaluator.revision
  if (armId === 'A') {
    let previous = 0
    for (let index = 0; index < stageDefinitions.length; index += 1) {
      const definition = stageDefinitions[index]
      const result = index === 0 ? 0 : finalRevision
      stages.push({
        stageId: definition.id,
        role: 'compact',
        sessionId,
        baselineRevision: previous,
        resultRevision: result,
      })
      previous = result
    }
  } else {
    let previous = 0
    for (let index = 0; index < stageDefinitions.length; index += 1) {
      const definition = stageDefinitions[index]
      let result
      if (index === stageDefinitions.length - 1) {
        result = finalRevision
      } else if (handoffBoundaries.has(definition.id)) {
        result = Math.max(previous, handoffBoundaries.get(definition.id))
      } else {
        result = previous
      }
      result = Math.max(previous, Math.min(result, finalRevision))
      stages.push({
        stageId: definition.id,
        role: definition.role,
        sessionId,
        baselineRevision: previous,
        resultRevision: result,
      })
      previous = result
    }
  }

  const findings = []
  const subjectId = evaluator.targetVisibility.subjectId ?? brief.deliberateOcclusion.subjectId
  const stageRoleForFinding = kind.stageRoleForFinding
  if (finishFlags.occlusionCorrected) {
    findings.push({
      findingId: `${runId}-finding-occlusion-fixed`,
      stageId: 'geometry',
      role: stageRoleForFinding,
      code: brief.deliberateOcclusion.code,
      severity: 'info',
      subjectId: STABLE_ID.test(subjectId) ? subjectId : 'part-window',
      viewId: 'front',
      revision: finalRevision,
      status: 'fixed',
      independent: false,
      summary: `Evaluator fixed-view visibility confirms the window is unobstructed at revision ${finalRevision}.`,
      source: 'evaluator',
    })
  } else {
    findings.push({
      findingId: `${runId}-finding-occlusion-open`,
      stageId: 'geometry',
      role: stageRoleForFinding,
      code: brief.deliberateOcclusion.code,
      severity: 'error',
      subjectId: STABLE_ID.test(subjectId) ? subjectId : 'part-window',
      viewId: 'front',
      revision: finalRevision,
      status: 'open',
      independent: false,
      summary:
        finishFlags.occlusionStatus === 'occluded'
          ? `Evaluator fixed-view visibility still measures the window occluded at revision ${finalRevision}.`
          : `Evaluator could not verify the required window target at revision ${finalRevision}.`,
      source: 'evaluator',
    })
  }

  const renders = brief.viewTargets.map((target) => ({
    viewId: target.id,
    stageId: 'reviewer',
    role: armId === 'A' ? 'compact' : 'reviewer',
    revision: finalRevision,
    sha256: evaluator.renders[target.id].sha256,
    width: evaluator.renders[target.id].width,
    height: evaluator.renders[target.id].height,
  }))

  const liveSession = {
    sessionId,
    role: kind.sessionRole,
    contextKind: 'single',
    independent: false,
    capabilities: compactCapabilities(kind.capabilitiesRole, helperProbe),
    usage: buildSessionUsage(usage),
    events: eventRecords,
  }

  const contextMeta = {
    contextId: `${runId}-context`,
    role: kind.sessionRole,
    stageId: 'director',
    opencodeSessionId: sessionId,
    contextKind: 'single',
    independent: false,
    readOnly: false,
    roleConfigured: armId === 'B' ? false : null,
    catalogRole: 'compact',
    roleFiltered: false,
    helper: helperEvidence(helperProbe),
    toolsListWireBytes: helperProbe.toolsListWireBytes,
    toolCount: helperProbe.toolCount,
    promptSha256,
    status,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    elapsedMs: turn.elapsedMs,
    toolCalls: extracted.calls.length,
    otherToolCalls: extracted.otherToolCalls.length,
    failures: extracted.calls.filter((call) => call.status === 'error').length,
    retries: extracted.calls.filter((call) => Number.isSafeInteger(call.retryOf)).length,
    usage,
    handoff:
      armId === 'B'
        ? {
            acceptedStages,
            boundaryRevisions: Object.fromEntries(handoffBoundaries),
            specialistCalls: specialistResults.handoffs.length,
          }
        : null,
    review: null,
  }

  const runLive = {
    runId,
    armId,
    replicate,
    capture: {
      method: kind.method,
      opencodeSessionIds: [sessionId],
      opencodeMode: 'standalone',
    },
    status,
    completion: {
      completed: status === 'completed',
      opencodeExitCode: turn.exitCode,
      opencodeSignal: turn.signal ?? null,
      killedReason: turn.killedReason,
      finalRevision,
      requestedRevision: brief.requestedFinishRevision,
      revisionMatched: finalRevision === brief.requestedFinishRevision,
      finalTextSha256: sha256Hex(extracted.finalText ?? ''),
      finalTextSummary: safeReportText(extracted.finalText, 'No final text', 240),
    },
    stageRequests: [
      {
        requestId: `${runId}-stage-0`,
        kind: armId === 'A' ? 'deliverable' : 'guided-guidance',
        stageId: 'director',
        role: kind.sessionRole,
        promptSha256,
        contextFresh: true,
        boundedBriefOnly: armId !== 'A',
      },
    ],
    correctionRequests: [],
    contexts: [contextMeta],
    writes: summarizeWrites(extracted.calls),
    calls: extracted.calls.length,
    failures: extracted.calls.filter((call) => call.status === 'error').length,
    retries: extracted.calls.filter((call) => Number.isSafeInteger(call.retryOf)).length,
    callsByTool: countBy(extracted.calls.map((call) => call.tool)),
    callsByRole: countBy(callsWithStage.map((entry) => entry.role)),
    otherToolCalls: extracted.otherToolCalls.length,
    errorsByCode: countBy(
      extracted.calls.filter((call) => call.errorCode).map((call) => call.errorCode),
    ),
    targetVisibility: {
      status: evaluator.targetVisibility.status,
      subjectId: evaluator.targetVisibility.subjectId,
      occluderId: evaluator.targetVisibility.occluderId,
      indicatorId: evaluator.targetVisibility.indicatorId,
      occlusionStatus: finishFlags.occlusionStatus,
      checks: evaluator.targetVisibility.checks,
    },
    retainedMarkings: evaluator.retainedMarkings,
    clipIntegrity: evaluator.clipIntegrity,
    renders: Object.fromEntries(
      brief.viewTargets.map((target) => [target.id, evaluator.renders[target.id]]),
    ),
    renderViewMapping: Object.fromEntries(
      brief.viewTargets.map((target) => [target.id, apiViewForTarget(target)]),
    ),
    latency: {
      wallMs: turn.elapsedMs,
      contextCount: 1,
      contextTimeoutMs: null,
      toolTimeoutMs: TOOL_TIMEOUT_MS,
    },
    tokens: {
      status: usage.status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      totalTokens: usage.totalTokens,
      reason: usage.reason,
    },
    costUsd: usage.costUsd,
    missingTelemetry: [],
    evaluatorSummary: evaluator.summary,
    presentRequiredIds: evaluator.presentRequiredIds,
  }
  if (usage.status !== 'measured') runLive.missingTelemetry.push('tokens:unavailable')
  if (usage.costUsd === null) runLive.missingTelemetry.push('cost:unavailable')

  const armInput = {
    armId,
    label: armId === 'A' ? 'ordinary-compact' : 'staged-single-context',
    contextMode: 'single-context',
    stageSpecific: armId === 'B',
    independentReview: false,
    model: MODEL,
    helper: helperEvidence(helperProbe),
    host,
    capabilities: compactCapabilities(kind.capabilitiesRole, helperProbe),
    liveCapture: {
      provenance: 'live-model-run',
      method: kind.method,
      runIds: [runId],
      sessionIds: [sessionId],
      opencodeMode: 'standalone',
      realSessionCount: 1,
      capturedAt: isoNow(),
    },
    sessions: [liveSession],
    stages,
    visualFindings: findings,
    interventions: [],
    renders,
    finish: {
      revision: finalRevision,
      occlusionCorrected: finishFlags.occlusionCorrected,
      paintPreserved: finishFlags.paintPreserved,
      animationPreserved: finishFlags.animationPreserved,
    },
  }

  const rawRun = {
    runId,
    armId,
    replicate,
    helperProbe,
    armInput,
    runLive,
    evaluator,
    session: liveSession,
    extracted,
    turn,
    promptSha256,
  }
  writeJson(path.join(runDir, 'run.json'), rawRun)
  return rawRun
}

async function runIsolatedArm({
  runId,
  replicate,
  options,
  brief,
  helperPath,
  evidenceDir,
  scratchRoot,
  host,
  editor,
  runDeadline,
}) {
  const armId = 'C'
  const runDir = path.join(evidenceDir, 'runs', runId)
  await mkdir(runDir, { recursive: true })
  const fresh = await resetApp({
    appPath: options.app,
    appBundleHelper: helperPath,
    priorHelper: helperPath,
    updatedHelper: helperPath,
  })
  const hostBrief = buildHostBrief(brief, fresh)
  const delegationRunId = `run-${runId.replace(/[^A-Za-z0-9._-]/g, '-')}`
  const views = brief.viewTargets.map((target) => ({ id: target.id, view: target.view }))
  const sessionSummaries = []
  const contexts = []
  const sessions = []
  const stageRequests = []
  const correctionRequests = []
  const interventions = []
  const reviewLoop = []
  const contextOrder = [
    { contextKind: 'director', role: 'director', stageId: 'director' },
    { contextKind: 'blockout', role: 'blockout', stageId: 'blockout' },
    { contextKind: 'reviewer-blockout', role: 'reviewer', stageId: 'reviewer', checkpoint: true },
    { contextKind: 'geometry', role: 'geometry', stageId: 'geometry' },
    { contextKind: 'surface', role: 'surface', stageId: 'surface' },
    { contextKind: 'animation', role: 'animation', stageId: 'animation' },
    { contextKind: 'reviewer-final', role: 'reviewer', stageId: 'reviewer', finalReviewer: true },
  ]
  let cumulativeCalls = 0
  let directorSessionId = null
  let checkpointReviewerSessionId = null
  let finalReviewerSessionId = null
  let routedFindings = []
  let firstReview = null
  let finalReview = null
  let checkpointRevision = null
  let status = 'completed'
  let stopReason = null
  let stopAll = false
  const revisionsByKind = {}

  for (let index = 0; index < contextOrder.length; index += 1) {
    const spec = contextOrder[index]
    if (stopAll) break
    if (Date.now() >= runDeadline - 5000) {
      status = 'timeout'
      stopReason = 'timeout'
      stopAll = true
      break
    }
    const contextId = `${runId}-ctx-${String(index + 1).padStart(2, '0')}-${spec.role}${spec.checkpoint ? '-checkpoint' : spec.finalReviewer ? '-final' : ''}`
    const scratchDir = path.join(scratchRoot, 'runs', runId, 'contexts', contextId)
    mkdirSync(scratchDir, { recursive: true })
    const roleAgent = `role-${spec.role}-${contextId.replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 80)
    const specialistId = `specialist-${spec.role}-${index + 1}`
    const roleConfigPath = path.join(scratchDir, 'specialist-config.json')
    writeJson(
      roleConfigPath,
      {
        version: 1,
        role: spec.role,
        delegation: { runId: delegationRunId, specialistId },
        brief: hostBrief,
      },
    )
    writeJson(
      path.join(scratchDir, 'opencode.json'),
      opencodeAgentConfig({ helperPath, configPath: roleConfigPath, agentName: roleAgent }),
    )
    const probe = await probeHelperDetailed(
      helperPath,
      ['--profile', HELPER_PROFILE, '--specialist-config', roleConfigPath],
      {
        buildId: options.expectedBuildId,
        fingerprint: options.expectedFingerprint,
        binarySha256: options.expectedBinarySha256,
      },
    )
    if (probe.toolNames.some((name) => !KNOWN_TOOL_SET.has(name))) {
      fail('role context catalog includes unexpected tool')
    }
    if (
      spec.role === 'reviewer' &&
      probe.toolNames.some((name) => probe.readOnlyByTool[name] !== true)
    ) {
      fail('reviewer catalog includes non-read-only tool')
    }
    const baseline = {
      projectName: fresh.projectName,
      generation: fresh.generation,
      revision: await summaryRevision(helperPath),
    }
    if (spec.role === 'reviewer') {
      // Reviewer uses the actual host summary revision (the scene may have changed).
    }
    const prompt = buildContextPrompt({
      brief,
      role: spec.role,
      contextKind: spec.contextKind,
      baseline,
      routedFindings,
      views,
    })
    const promptSha256 = sha256Hex(prompt)
    const deadline = Math.min(runDeadline, Date.now() + CONTEXT_MAX_WALL_MS)
    const rawLogPath = path.join(runDir, `context-${String(index + 1).padStart(2, '0')}.jsonl`)
    const stderrPath = path.join(runDir, `context-${String(index + 1).padStart(2, '0')}.stderr.log`)
    const turn = await runOpencodeTurn({
      cwd: scratchDir,
      agent: roleAgent,
      prompt,
      title: `Specialist C ${runId} ${spec.contextKind}`,
      rawLogPath,
      stderrPath,
      deadlineMs: deadline,
      maxCalls: brief.budget.maxCalls ?? 120,
      priorCallCount: cumulativeCalls,
    })
    const events = parseOpencodeLines(readJsonlSafe(rawLogPath))
    const extracted = extractToolCalls(events, { contextStartMs: turn.startedAtMs })
    cumulativeCalls += extracted.calls.length
    let sessionId = extracted.sessionId
    if (!sessionId || !STABLE_ID.test(sessionId)) {
      sessionId = `${runId}-context-${index + 1}-session-missing`
    }
    if (spec.role === 'director') directorSessionId = sessionId
    if (spec.checkpoint) checkpointReviewerSessionId = sessionId
    if (spec.finalReviewer) finalReviewerSessionId = sessionId
    const usage = usageFromEvents(events, turn.elapsedMs)
    const contextStatus =
      turn.killedReason ??
      (turn.error || (turn.exitCode !== null && turn.exitCode !== 0) ? 'failed' : 'completed')
    if (contextStatus !== 'completed') {
      const localTimeout =
        turn.killedReason === 'timeout' && Date.now() < runDeadline - 15000
      if (localTimeout) {
        if (status === 'completed') status = 'partial'
        stopReason = stopReason ?? 'context-timeout'
      } else {
        status = turn.killedReason ?? 'failed'
        stopReason = contextStatus
        stopAll = true
      }
    }
    const eventRecords = extracted.calls.map((call) =>
      sanitizeEventForSchema(call, { role: spec.role, stageId: 'reviewer' === spec.role ? 'reviewer' : spec.role }),
    )
    const capabilities = compactCapabilities(spec.role, probe)
    const parentSessionId = spec.role === 'director' ? null : directorSessionId
    const session = {
      sessionId,
      role: spec.role,
      contextKind: 'fresh',
      independent: spec.role === 'reviewer',
      ...(parentSessionId ? { parentSessionId } : {}),
      helper: helperEvidence(probe, spec.role),
      capabilities,
      usage: buildSessionUsage(usage),
      events: eventRecords,
    }
    sessions.push(session)
    const handoff = findAcceptedHandoff(extracted.calls)
    const review = spec.role === 'reviewer' ? reviewOutcomeFromContext(extracted.calls) : null
    let afterRevision = baseline.revision
    if (contextStatus === 'completed' || extracted.calls.length > 0) {
      afterRevision = await summaryRevision(helperPath)
    }
    revisionsByKind[spec.contextKind] = afterRevision
    const contextMeta = {
      contextId,
      role: spec.role,
      stageId: spec.stageId,
      opencodeSessionId: sessionId,
      parentSessionId,
      contextKind: 'fresh',
      independent: spec.role === 'reviewer',
      readOnly: spec.role === 'reviewer',
      roleConfigured: true,
      catalogRole: spec.role,
      roleFiltered: true,
      checkpoint: spec.checkpoint === true,
      finalReviewer: spec.finalReviewer === true,
      delegation: { runId: delegationRunId, specialistId },
      allowedTools: probe.toolNames,
      helper: helperEvidence(probe, spec.role),
      toolsListWireBytes: probe.toolsListWireBytes,
      toolCount: probe.toolCount,
      promptSha256,
      status: contextStatus,
      baselineRevision: baseline.revision,
      resultRevision: afterRevision,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      elapsedMs: turn.elapsedMs,
      toolCalls: extracted.calls.length,
      otherToolCalls: extracted.otherToolCalls.length,
      failures: extracted.calls.filter((call) => call.status === 'error').length,
      retries: extracted.calls.filter((call) => Number.isSafeInteger(call.retryOf)).length,
      usage,
      handoff: handoff
        ? {
            accepted: true,
            fromRole: handoff.fromRole,
            nextRole: handoff.nextRole,
            revision: Number.isSafeInteger(handoff.baseline?.revision)
              ? handoff.baseline.revision
              : null,
          }
        : { accepted: false, fromRole: spec.role, nextRole: null, revision: null },
      review:
        review === null
          ? null
          : {
              started: review.started,
              submitted: review.submitted,
              outcome: review.outcome,
              passed: review.passed,
              views: review.views,
              findingCount: review.findings.length,
            },
    }
    contexts.push(contextMeta)
    stageRequests.push({
      requestId: `${runId}-stage-${index + 1}`,
      kind: spec.checkpoint || spec.finalReviewer ? 'reviewer-verification' : 'role-stage',
      stageId: spec.stageId,
      role: spec.role,
      contextId,
      promptSha256,
      contextFresh: true,
      boundedBriefOnly: true,
      parentSessionId,
    })
    if (review) {
      if (spec.checkpoint) {
        firstReview = {
          round: 1,
          checkpoint: 'after-blockout',
          reviewerContextId: contextId,
          reviewerSessionId: sessionId,
          revision: baseline.revision,
          resultRevision: afterRevision,
          views: review.views.length > 0 ? review.views : views.map((view) => view.id),
          outcome: review.outcome,
          findings: review.findings,
          routedTo: review.findings.length > 0 ? review.findings.map((finding) => finding.suggestedOwnerRole) : [],
        }
        reviewLoop.push(firstReview)
        routedFindings = review.findings.map((finding) => ({
          ...finding,
          recheckViews: review.recheckViews.map((view) => view.id),
        }))
        for (let findingIndex = 0; findingIndex < routedFindings.length; findingIndex += 1) {
          const finding = routedFindings[findingIndex]
          correctionRequests.push({
            correctionId: `${runId}-correction-${findingIndex + 1}`,
            kind: 'reviewer-routing',
            findingCode: finding.code,
            ownerRole: finding.suggestedOwnerRole,
            stageId: finding.suggestedOwnerRole,
            role: finding.suggestedOwnerRole,
            revision: baseline.revision,
            summary:
              safeReportText(
                `Fresh reviewer routed ${finding.code} to ${finding.suggestedOwnerRole} for same-view recheck.`,
                'Reviewer finding routed to owner role.',
                200,
              ),
          })
        }
        if (routedFindings.length > 0) {
          interventions.push({
            interventionId: `${runId}-int-1`,
            stageId: routedFindings[0].suggestedOwnerRole,
            kind: 'reviewer',
            revision: baseline.revision,
            summary:
              'Independent reader finding routed to owner context; same approved views are rechecked by a fresh final reviewer.',
          })
        }
      } else if (spec.finalReviewer) {
        finalReview = {
          round: reviewLoop.length + 1,
          checkpoint: 'final',
          reviewerContextId: contextId,
          reviewerSessionId: sessionId,
          revision: baseline.revision,
          resultRevision: afterRevision,
          views: review.views.length > 0 ? review.views : views.map((view) => view.id),
          sameApprovedViews:
            (review.views.length > 0 ? review.views : views.map((view) => view.id)).join(',') ===
            (firstReview?.views ?? views.map((view) => view.id)).join(','),
          outcome: review.outcome,
          passed: review.passed,
          findings: review.findings,
          routedTo: review.findings.map((finding) => finding.suggestedOwnerRole),
        }
        reviewLoop.push(finalReview)
      }
    }
  }

  await killAndWait([helperPath])
  const evaluator = await evaluateFinalScene({ helperPath, brief, evidenceDir, runId })
  requireEvaluatorUsable(evaluator, runId)
  const finishFlags = evaluateSceneFinishFlags(evaluator)
  const finalRevision = evaluator.revision
  if (!directorSessionId) directorSessionId = sessions[0]?.sessionId ?? `${runId}-session-missing`
  const stageIdByKind = {
    director: 'director',
    blockout: 'blockout',
    geometry: 'geometry',
    surface: 'surface',
    animation: 'animation',
    'reviewer-final': 'reviewer',
  }
  const stageSessionByKind = {
    director: sessions.find((session, idx) => contexts[idx].stageId === 'director')?.sessionId,
    blockout: sessions.find((session, idx) => contexts[idx].stageId === 'blockout')?.sessionId,
    geometry: sessions.find((session, idx) => contexts[idx].stageId === 'geometry')?.sessionId,
    surface: sessions.find((session, idx) => contexts[idx].stageId === 'surface')?.sessionId,
    animation: sessions.find((session, idx) => contexts[idx].stageId === 'animation')?.sessionId,
    'reviewer-final': finalReviewerSessionId,
  }
  const stageDefinitions = brief.stages
  const stages = []
  let previous = 0
  for (let index = 0; index < stageDefinitions.length; index += 1) {
    const definition = stageDefinitions[index]
    const sessionId =
      definition.id === 'reviewer'
        ? stageSessionByKind['reviewer-final']
        : stageSessionByKind[definition.id]
    const contextIndex = contexts.findIndex((context) => context.stageId === definition.id && !context.checkpoint)
    const resultRevisionRaw =
      definition.id === 'reviewer'
        ? finalRevision
        : contexts[contextIndex]?.resultRevision
    const resultRevision = Math.max(
      previous,
      Math.min(Number.isSafeInteger(resultRevisionRaw) ? resultRevisionRaw : previous, finalRevision),
    )
    stages.push({
      stageId: definition.id,
      role: definition.role,
      sessionId: sessionId ?? directorSessionId,
      baselineRevision: previous,
      resultRevision,
    })
    previous = resultRevision
  }
  stages[stages.length - 1].resultRevision = finalRevision

  const findings = []
  const subjectId = evaluator.targetVisibility.subjectId ?? brief.deliberateOcclusion.subjectId
  if (firstReview) {
    for (let index = 0; index < firstReview.findings.length; index += 1) {
      const raw = firstReview.findings[index]
      const code = /^[a-z][a-z0-9-]{0,63}$/.test(raw.code ?? '') ? raw.code : 'review-finding'
      const severity = raw.severity === 'blocking' ? 'error' : raw.severity === 'info' ? 'info' : 'warning'
      const subjectRaw =
        Array.isArray(raw.affectedIds) && typeof raw.affectedIds[0] === 'string'
          ? raw.affectedIds[0]
          : 'part-window'
      const viewRaw = raw.camera?.view
      findings.push({
        findingId: `${runId}-reviewer-checkpoint-finding-${index + 1}`,
        stageId: 'reviewer',
        role: 'reviewer',
        code,
        severity,
        subjectId: STABLE_ID.test(subjectRaw) ? subjectRaw : 'part-window',
        viewId: ['front', 'three-quarter', 'side'].includes(viewRaw) ? viewRaw : 'front',
        revision: Number.isSafeInteger(firstReview.revision) ? firstReview.revision : 0,
        status: 'open',
        independent: true,
        summary: safeReportText(raw.summary, 'Independent checkpoint reviewer finding', 240),
        source: 'model',
      })
    }
  }
  if (finalReview) {
    for (let index = 0; index < finalReview.findings.length; index += 1) {
      const raw = finalReview.findings[index]
      const code = /^[a-z][a-z0-9-]{0,63}$/.test(raw.code ?? '') ? raw.code : 'review-finding'
      const severity = raw.severity === 'blocking' ? 'error' : raw.severity === 'info' ? 'info' : 'warning'
      const subjectRaw =
        Array.isArray(raw.affectedIds) && typeof raw.affectedIds[0] === 'string'
          ? raw.affectedIds[0]
          : 'part-window'
      const viewRaw = raw.camera?.view
      findings.push({
        findingId: `${runId}-reviewer-final-finding-${index + 1}`,
        stageId: 'reviewer',
        role: 'reviewer',
        code,
        severity,
        subjectId: STABLE_ID.test(subjectRaw) ? subjectRaw : 'part-window',
        viewId: ['front', 'three-quarter', 'side'].includes(viewRaw) ? viewRaw : 'front',
        revision: finalRevision,
        status: 'open',
        independent: true,
        summary: safeReportText(raw.summary, 'Independent final reviewer finding', 240),
        source: 'model',
      })
    }
  }
  const hasModelReviewerFinding = findings.some(
    (finding) => finding.role === 'reviewer' && finding.independent && finding.source === 'model',
  )
  if (!hasModelReviewerFinding) {
    findings.push({
      findingId: `${runId}-reviewer-verification`,
      stageId: 'reviewer',
      role: 'reviewer',
      code: brief.deliberateOcclusion.code,
      severity: finishFlags.occlusionCorrected ? 'info' : 'error',
      subjectId: STABLE_ID.test(subjectId) ? subjectId : 'part-window',
      viewId: 'front',
      revision: finalRevision,
      status: finishFlags.occlusionCorrected ? 'fixed' : 'open',
      independent: true,
      summary:
        finishFlags.occlusionCorrected
          ? `Independent final reviewer context accepted complete fixed views; evaluator visibility confirms the window unobstructed at revision ${finalRevision}.`
          : `Independent final reviewer context did not record a passing recheck; evaluator visibility measured the window not confirmed unobstructed at revision ${finalRevision}.`,
      source: 'evaluator',
    })
  } else if (finishFlags.occlusionCorrected) {
    const alreadyFixed = findings.some(
      (finding) =>
        finding.code === brief.deliberateOcclusion.code && finding.status === 'fixed',
    )
    if (!alreadyFixed) {
      findings.push({
        findingId: `${runId}-evaluator-occlusion-fixed`,
        stageId: 'reviewer',
        role: 'reviewer',
        code: brief.deliberateOcclusion.code,
        severity: 'info',
        subjectId: STABLE_ID.test(subjectId) ? subjectId : 'part-window',
        viewId: 'front',
        revision: finalRevision,
        status: 'fixed',
        independent: true,
        summary: `Evaluator fixed-view visibility confirms the window unobstructed at revision ${finalRevision} after independent review.`,
        source: 'evaluator',
      })
    }
  }

  const renders = brief.viewTargets.map((target) => ({
    viewId: target.id,
    stageId: 'reviewer',
    role: 'reviewer',
    revision: finalRevision,
    sha256: evaluator.renders[target.id].sha256,
    width: evaluator.renders[target.id].width,
    height: evaluator.renders[target.id].height,
  }))

  const checkpointSessionIds = checkpointReviewerSessionId ? [checkpointReviewerSessionId] : []
  const armInput = {
    armId: 'C',
    label: 'staged-isolated-specialists',
    contextMode: 'fresh-contexts',
    stageSpecific: true,
    independentReview: true,
    model: MODEL,
    helper: helperEvidence(
      {
        ...contexts[0]?.helper,
        serverName: contexts[0]?.helper?.serverName ?? 'lowpoly-modler',
        serverVersion: contexts[0]?.helper?.serverVersion ?? '0.1.0',
        protocolVersion: contexts[0]?.helper?.protocolVersion ?? PROTOCOL_VERSION,
        profile: 'release',
        catalogProfile: 'compact',
        buildId: options.expectedBuildId,
        catalogFingerprint: options.expectedFingerprint,
        schemaFingerprint: null,
        binarySha256: options.expectedBinarySha256,
        identityStatus: 'match',
        verified: true,
        verifiedWith: 'specialist-benchmark-live-probe',
        toolsListWireBytes: contexts[0]?.helper?.toolsListWireBytes ?? null,
        toolCount: contexts[0]?.helper?.toolCount ?? null,
      },
      'director',
    ),
    host,
    capabilities: {
      profile: 'compact',
      catalogRole: 'director',
      roleFiltered: true,
      toolCount: contexts[0]?.toolCount ?? null,
      readOnly: false,
    },
    liveCapture: {
      provenance: 'live-model-run',
      method: 'live-opencode-isolated-contexts',
      runIds: [runId],
      sessionIds: sessions.map((session) => session.sessionId),
      checkpointSessionIds,
      opencodeMode: 'standalone',
      realSessionCount: sessions.length,
      sequentialWriter: true,
      capturedAt: isoNow(),
    },
    ...(checkpointSessionIds.length > 0 ? { checkpointSessionIds } : {}),
    sessions,
    stages,
    visualFindings: findings,
    interventions,
    renders,
    finish: {
      revision: finalRevision,
      occlusionCorrected: finishFlags.occlusionCorrected,
      paintPreserved: finishFlags.paintPreserved,
      animationPreserved: finishFlags.animationPreserved,
    },
  }

  const calls = contexts.flatMap((context, idx) => {
    const contextIndex = idx
    return sessions[contextIndex].events.map((event) => event.tool)
  })
  const allContextCalls = sessions.flatMap((session) => session.events)
  const runLive = {
    runId,
    armId: 'C',
    replicate,
    capture: {
      method: 'live-opencode-isolated-contexts',
      opencodeSessionIds: sessions.map((session) => session.sessionId),
      opencodeMode: 'standalone',
      contextCount: sessions.length,
      sequentialWriter: true,
      delegationRunId,
    },
    status,
    completion: {
      completed: status === 'completed',
      stopReason,
      finalRevision,
      requestedRevision: brief.requestedFinishRevision,
      revisionMatched: finalRevision === brief.requestedFinishRevision,
      contextCountExecuted: sessions.length,
      plannedContextCount: contextOrder.length,
      reviewRounds: reviewLoop.length,
      finalReviewOutcome: finalReview?.outcome ?? 'missing',
      finalReviewPassed: finalReview?.passed === true,
    },
    stageRequests,
    correctionRequests,
    contexts: contexts.map((context, idx) => ({
      ...context,
      sessionId: sessions[idx].sessionId,
    })),
    reviewLoop,
    writes: { attempted: 0, successful: 0, failed: 0, retries: 0, errorsByCode: {} },
    calls: allContextCalls.length,
    failures: allContextCalls.filter((event) => event.errorCode !== null).length,
    retries: allContextCalls.filter((event) => Number.isSafeInteger(event.retryOf)).length,
    callsByTool: countBy(allContextCalls.map((event) => event.tool)),
    callsByRole: countBy(contexts.flatMap((context, idx) => sessions[idx].events.map(() => context.role))),
    errorsByCode: countBy(
      allContextCalls.filter((event) => event.errorCode).map((event) => event.errorCode),
    ),
    otherToolCalls: contexts.reduce((sum, context) => sum + context.otherToolCalls, 0),
    targetVisibility: {
      status: evaluator.targetVisibility.status,
      subjectId: evaluator.targetVisibility.subjectId,
      occluderId: evaluator.targetVisibility.occluderId,
      indicatorId: evaluator.targetVisibility.indicatorId,
      occlusionStatus: finishFlags.occlusionStatus,
      checks: evaluator.targetVisibility.checks,
    },
    retainedMarkings: evaluator.retainedMarkings,
    clipIntegrity: evaluator.clipIntegrity,
    renders: Object.fromEntries(
      brief.viewTargets.map((target) => [target.id, evaluator.renders[target.id]]),
    ),
    renderViewMapping: Object.fromEntries(
      brief.viewTargets.map((target) => [target.id, apiViewForTarget(target)]),
    ),
    latency: {
      wallMs: contexts.reduce((sum, context) => sum + context.elapsedMs, 0),
      contextCount: contexts.length,
      contextTimeoutMs: CONTEXT_MAX_WALL_MS,
      toolTimeoutMs: TOOL_TIMEOUT_MS,
      perContextMs: contexts.map((context) => context.elapsedMs),
    },
    tokens: sumUsageFields(contexts.map((context) => context.usage)),
    costUsd: sumCostFields(contexts.map((context) => context.usage)),
    missingTelemetry: [],
    evaluatorSummary: evaluator.summary,
    presentRequiredIds: evaluator.presentRequiredIds,
    contextsByRole: countBy(contexts.map((context) => context.role)),
    checkpointRevision,
  }

  // The C capture summary of write tools is derived from the recorded events below.
  const writeTools = new Set([
    'apply_edits',
    'style_parts',
    'create_part',
    'repeat',
    'assemble',
    'build_assembly',
    'save_project',
    'bake_surface_normals',
    'assign_normal_map',
  ])
  const writeEvents = allContextCalls.filter((event) => writeTools.has(event.tool))
  const writeFailures = writeEvents.filter((event) => event.errorCode !== null)
  runLive.writes = {
    attempted: writeEvents.length,
    successful: writeEvents.length - writeFailures.length,
    failed: writeFailures.length,
    retries: writeEvents.filter((event) => Number.isSafeInteger(event.retryOf)).length,
    errorsByCode: countBy(
      writeFailures.filter((event) => event.errorCode).map((event) => event.errorCode),
    ),
  }
  // Attach owner-role routing observation from the first checkpoint review.
  runLive.checkpointRevision =
    contexts.find((context) => context.checkpoint)?.resultRevision ??
    contexts.find((context) => context.contextId.includes('ctx-03'))?.baselineRevision ??
    null

  const usageTotals = sumUsageFields(contexts.map((context) => context.usage))
  if (usageTotals.status !== 'measured') runLive.missingTelemetry.push('tokens:unavailable')
  if (runLive.costUsd === null) runLive.missingTelemetry.push('cost:unavailable')

  const rawRun = {
    runId,
    armId,
    replicate,
    helperProbe: contexts[0]?.helper ?? null,
    armInput,
    runLive,
    evaluator,
    sessions,
    contexts,
    reviewLoop,
    turns: contexts,
  }
  writeJson(path.join(runDir, 'run.json'), rawRun)
  return rawRun
}

async function summaryRevision(helperPath) {
  await killAndWait([helperPath])
  const summary = await readAppSummary(helperPath)
  return summary.revision
}

function sumUsageFields(usages) {
  const measured = usages.length > 0 && usages.every((usage) => usage.status === 'measured')
  if (!measured) {
    return {
      status: 'unavailable',
      inputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      reason: 'sessions-unavailable',
    }
  }
  return {
    status: 'measured',
    inputTokens: usages.reduce((sum, usage) => sum + usage.inputTokens, 0),
    outputTokens: usages.reduce((sum, usage) => sum + usage.outputTokens, 0),
    reasoningTokens: usages.reduce((sum, usage) => sum + usage.reasoningTokens, 0),
    totalTokens: usages.reduce((sum, usage) => sum + usage.totalTokens, 0),
    reason: null,
  }
}

function sumCostFields(usages) {
  if (usages.length === 0 || usages.some((usage) => usage.costUsd === null)) return null
  return usages.reduce((sum, usage) => sum + usage.costUsd, 0)
}

class HadalCapabilityError extends Error {
  constructor(code, detail, gap = {}) {
    super(`Hadal capability gap (${code}): ${detail}`)
    this.name = 'HadalCapabilityError'
    this.code = code
    this.gap = { code, capability: 'hadal-live-runner', detail, ...gap }
    this.attemptedRealCalls = 0
  }
}

export class HadalArmError extends Error {
  constructor(code, detail, extra = {}) {
    super(detail)
    this.name = 'HadalArmError'
    this.code = code
    Object.assign(this, extra)
  }
}

function hadalArmError(code, detail, extra = {}) {
  return new HadalArmError(code, detail, extra)
}

export function defaultHadalCapabilityGap() {
  return {
    ok: false,
    supported: false,
    code: 'reset-open-scripted-path-unavailable',
    capability: 'scripted-open-at-revision-zero',
    detail:
      'The release desktop app shell exposes open_project only as a pending native file-picker request; no caller-supplied path reset/open route is compiled outside the wdio-webdriver test build.',
    unblocks:
      'Provide a trusted reset adapter that opens a staged disposable archive copy at revision 0, or run against a test build with a scripted open route and authorized configured model access.',
  }
}

const ISOLATED_WDIO_HOST_DIR = 'isolated-wdio-host'
const ISOLATED_WDIO_APP_NAME = 'Lowpoly Modler.app'
const ISOLATED_WDIO_MARKER = 'LOWPOLY_WDIO_OPEN_PATH'
const ISOLATED_WDIO_INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>English</string>
	<key>CFBundleDisplayName</key>
	<string>Lowpoly Modler</string>
	<key>CFBundleExecutable</key>
	<string>lowpoly-modler</string>
	<key>CFBundleIdentifier</key>
	<string>dev.lowpolymodler.desktop</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>Lowpoly Modler</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>0.1.0</string>
	<key>CFBundleVersion</key>
	<string>0.1.0</string>
	<key>LSApplicationCategoryType</key>
	<string>public.app-category.graphics-design</string>
	<key>LSMinimumSystemVersion</key>
	<string>10.13</string>
	<key>NSHighResolutionCapable</key>
	<true/>
</dict>
</plist>
`

function isolatedWdioGap(detail) {
  return {
    ok: false,
    supported: false,
    code: 'wdio-test-build-invalid',
    capability: 'isolated-wdio-test-host',
    detail: safeReportText(detail, 'isolated wdio test build is invalid', 240),
    unblocks:
      'Pass --wdio-test-build pointing at a fresh release test build directory containing executable lowpoly-modler (with scripted open support) and modler-mcp.',
  }
}

function isolatedWdioError(detail) {
  const gap = isolatedWdioGap(detail)
  return new HadalCapabilityError(gap.code, gap.detail, gap)
}

export function provisionIsolatedWdioHost({ testBuildDir, scratchRoot }) {
  if (
    typeof testBuildDir !== 'string' ||
    testBuildDir.length === 0 ||
    typeof scratchRoot !== 'string' ||
    scratchRoot.length === 0
  ) {
    throw isolatedWdioError('isolated wdio test build requires a source directory and scratch root')
  }
  const sourceDir = path.resolve(testBuildDir)
  const sourceBinary = path.join(sourceDir, 'lowpoly-modler')
  const sourceHelper = path.join(sourceDir, 'modler-mcp')
  const verifyExecutable = (filePath, label, { requireMarker = false } = {}) => {
    let stat
    try {
      stat = statSync(filePath)
    } catch {
      throw isolatedWdioError(`${label} is missing from the wdio test build`)
    }
    if (!stat.isFile()) {
      throw isolatedWdioError(`${label} is not a file in the wdio test build`)
    }
    try {
      accessSync(filePath, fsConstants.X_OK)
    } catch {
      throw isolatedWdioError(`${label} is not executable in the wdio test build`)
    }
    if (requireMarker) {
      let bytes
      try {
        bytes = readFileSync(filePath)
      } catch {
        throw isolatedWdioError(`${label} could not be read from the wdio test build`)
      }
      if (!bytes.includes(Buffer.from(ISOLATED_WDIO_MARKER, 'utf8'))) {
        throw isolatedWdioError(`${label} lacks the supported scripted open marker`)
      }
    }
  }
  verifyExecutable(sourceBinary, 'lowpoly-modler', { requireMarker: true })
  verifyExecutable(sourceHelper, 'modler-mcp')
  const hostRoot = path.join(path.resolve(scratchRoot), ISOLATED_WDIO_HOST_DIR)
  const appPath = path.join(hostRoot, ISOLATED_WDIO_APP_NAME)
  const macosDir = path.join(appPath, 'Contents', 'MacOS')
  rmSync(hostRoot, { recursive: true, force: true })
  mkdirSync(macosDir, { recursive: true })
  const binaryPath = path.join(macosDir, 'lowpoly-modler')
  const helperPath = path.join(macosDir, 'modler-mcp')
  copyFileSync(sourceBinary, binaryPath)
  chmodSync(binaryPath, 0o755)
  copyFileSync(sourceHelper, helperPath)
  chmodSync(helperPath, 0o755)
  writeFileSync(path.join(appPath, 'Contents', 'Info.plist'), ISOLATED_WDIO_INFO_PLIST, 'utf8')
  if (!existsSync(binaryPath) || !existsSync(helperPath)) {
    throw isolatedWdioError('isolated wdio test host bundle could not be provisioned')
  }
  return {
    hostRoot,
    appPath,
    binaryPath,
    helperPath,
    markerVerified: true,
    isolated: true,
  }
}

function createShortIsolatedSocket() {
  const token = `${process.pid}-${randomBytes(5).toString('hex')}`.replace(/[^A-Za-z0-9._-]/g, '-')
  const dir = path.join(tmpdir(), 'opencode', `lm-${token}`)
  const socketPath = path.join(dir, 's.sock')
  if (Buffer.byteLength(socketPath, 'utf8') > 100) {
    throw hadalArmError('isolated-socket-path-too-long', 'isolated socket path exceeds platform limit')
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  return { dir, socketPath }
}

function hadalSetupEvent({ seq, tool, args, result, startedAt, setupStart, baseRevision = undefined }) {
  const responseText =
    typeof result?.text === 'string' && result.text.length > 0
      ? result.text
      : result?.structuredContent
        ? stableJson(result.structuredContent)
        : ''
  const event = {
    seq,
    tool,
    phase: 'harness-setup',
    requestBytes: Buffer.byteLength(stableJson(args ?? {}), 'utf8'),
    responseBytes: Buffer.byteLength(responseText, 'utf8'),
    elapsedMs: Math.max(0, Date.now() - startedAt),
    offsetMs: Math.max(0, startedAt - setupStart),
    errorCode: result?.isError ? result.errorCode ?? 'tool-error' : null,
  }
  if (Number.isSafeInteger(baseRevision)) event.baseRevision = baseRevision
  const revision =
    result?.structuredContent && Number.isSafeInteger(result.structuredContent.revision)
      ? result.structuredContent.revision
      : null
  if (revision !== null) event.revision = revision
  return event
}

function hadalOpenToolError(result, phase) {
  const code =
    (typeof result?.errorCode === 'string' && result.errorCode) ||
    (typeof result?.structuredContent?.code === 'string' && result.structuredContent.code) ||
    'reset-open-failed'
  return hadalArmError(code, `${phase} failed: ${code}`, { attemptedRealCalls: 0 })
}

export function createDefaultHadalAdapter(overrides = {}) {
  const {
    wdioTestBuild = null,
    scratchRoot = null,
    isolatedHost = null,
    ...methodOverrides
  } = overrides
  const isolated = Boolean(wdioTestBuild)
  let hostProvision = isolatedHost
  let activeLaunch = null

  const ensureHost = () => {
    if (!isolated) return null
    if (
      hostProvision &&
      hostProvision.binaryPath &&
      existsSync(hostProvision.binaryPath) &&
      hostProvision.helperPath &&
      existsSync(hostProvision.helperPath)
    ) {
      return hostProvision
    }
    hostProvision = provisionIsolatedWdioHost({ testBuildDir: wdioTestBuild, scratchRoot })
    return hostProvision
  }

  const cleanupActiveLaunch = async () => {
    const launch = activeLaunch
    activeLaunch = null
    if (!launch) return
    const child = launch.child
    if (child && !launch.exited) {
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore already-exited child.
      }
      for (let attempt = 0; attempt < 20 && !launch.exited; attempt += 1) {
        await sleep(50)
      }
      if (!launch.exited) {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore.
        }
        for (let attempt = 0; attempt < 10 && !launch.exited; attempt += 1) {
          await sleep(30)
        }
      }
    }
    if (launch.socketDir) {
      try {
        rmSync(launch.socketDir, { recursive: true, force: true })
      } catch {
        // Ignore cleanup failure.
      }
    }
    if (launch.runRoot) {
      try {
        rmSync(launch.runRoot, { recursive: true, force: true })
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  const removeHostBundle = () => {
    if (!isolated || !hostProvision?.hostRoot) return
    try {
      rmSync(hostProvision.hostRoot, { recursive: true, force: true })
    } catch {
      // Ignore cleanup failure.
    }
    hostProvision = null
  }

  const openIsolated = async ({ copyPath, helperPath, scenario, expectedRevision, runId }) => {
    const host = ensureHost()
    await cleanupActiveLaunch()
    const helperPathUse = helperPath || host.helperPath
    const resolvedRunId =
      (typeof runId === 'string' && runId.length > 0 ? runId : null) ||
      (/\/runs\/([^/]+)\//.exec(copyPath)?.[1] ?? `run-${Date.now()}`)
    const scratchBase = path.resolve(scratchRoot)
    const isolatedRunRoot = path.join(scratchBase, 'runs', resolvedRunId, 'isolated')
    const homeDir = path.join(isolatedRunRoot, 'home')
    const saveDir = path.join(isolatedRunRoot, 'save')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(saveDir, { recursive: true })
    const savePath = path.join(saveDir, 'saved.lowpoly')
    const { dir: socketDir, socketPath } = createShortIsolatedSocket()
    const launch = {
      child: null,
      pid: null,
      socketDir,
      socketPath,
      homeDir,
      runRoot: isolatedRunRoot,
      helperEnv: { MODLER_SCENE_SOCKET: socketPath },
      exited: false,
      spawnError: null,
    }
    let child
    try {
      child = spawn(host.binaryPath, [], {
        cwd: ROOT,
        env: {
          ...process.env,
          CFFIXED_USER_HOME: homeDir,
          HOME: homeDir,
          LOWPOLY_WDIO_FILE_MODE: 'success',
          LOWPOLY_WDIO_OPEN_PATH: copyPath,
          LOWPOLY_WDIO_SAVE_PATH: savePath,
          MODLER_SCENE_SOCKET: socketPath,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      })
    } catch (error) {
      try {
        rmSync(socketDir, { recursive: true, force: true })
        rmSync(isolatedRunRoot, { recursive: true, force: true })
      } catch {
        // Ignore cleanup failure.
      }
      throw hadalArmError(
        'reset-host-launch-failed',
        safeReportText(error instanceof Error ? error.message : 'isolated host launch failed', 'isolated host launch failed', 240),
        { attemptedRealCalls: 0 },
      )
    }
    launch.child = child
    launch.pid = child.pid ?? null
    child.on('error', (error) => {
      launch.exited = true
      launch.spawnError = error
    })
    child.on('exit', () => {
      launch.exited = true
    })
    activeLaunch = launch
    const setupStart = Date.now()
    const events = []
    let client = null
    try {
      try {
        client = new McpClient(helperPathUse, ['--profile', HELPER_PROFILE], launch.helperEnv)
        await client.initialize()
      } catch (error) {
        throw hadalArmError(
          'reset-host-ready-failed',
          safeReportText(error instanceof Error ? error.message : 'isolated helper initialize failed', 'isolated helper initialize failed', 240),
          { attemptedRealCalls: 0 },
        )
      }
      let freshSummary = null
      let lastError = 'summary-unavailable'
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (launch.exited) {
          lastError = 'host-exited'
          break
        }
        const callStart = Date.now()
        let result
        try {
          result = await client.callTool('inspect_scene', { query: { kind: 'summary' } }, 10000)
        } catch (error) {
          lastError = error instanceof Error ? error.message : 'summary-failed'
          await sleep(250)
          continue
        }
        events.push(
          sanitizeEvent(
            hadalSetupEvent({
              seq: events.length,
              tool: 'inspect_scene',
              args: { query: { kind: 'summary' } },
              result,
              startedAt: callStart,
              setupStart,
            }),
          ),
        )
        if (!result.isError && result.structuredContent?.kind === 'summary') {
          freshSummary = result.structuredContent
          break
        }
        lastError = result.errorCode ?? 'summary-unavailable'
        await sleep(250)
      }
      if (!freshSummary) {
        throw hadalArmError('reset-host-ready-timeout', `isolated host summary unavailable: ${lastError}`, {
          attemptedRealCalls: 0,
        })
      }
      const startArgs = { baseRevision: freshSummary.revision }
      const startAt = Date.now()
      const startResult = await client.callTool('open_project', startArgs)
      events.push(
        sanitizeEvent(
          hadalSetupEvent({
            seq: events.length,
            tool: 'open_project',
            args: startArgs,
            result: startResult,
            startedAt: startAt,
            setupStart,
            baseRevision: freshSummary.revision,
          }),
        ),
      )
      if (startResult.isError) throw hadalOpenToolError(startResult, 'open_project start')
      const startStructured = startResult.structuredContent
      if (
        !startStructured ||
        typeof startStructured !== 'object' ||
        startStructured.outcome !== 'pending' ||
        typeof startStructured.requestId !== 'string' ||
        startStructured.requestId.length === 0
      ) {
        throw hadalArmError(
          'reset-transition-mismatch',
          'open_project did not return a pending requestId',
          { attemptedRealCalls: 0 },
        )
      }
      const requestId = startStructured.requestId
      const pollStarted = Date.now()
      let terminal = null
      let reacquired = null
      let replacedCount = 0
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (Date.now() - pollStarted > 30000) break
        await sleep(250)
        const pollArgs = { baseRevision: freshSummary.revision, requestId }
        const pollAt = Date.now()
        const pollResult = await client.callTool('open_project', pollArgs)
        events.push(
          sanitizeEvent(
            hadalSetupEvent({
              seq: events.length,
              tool: 'open_project',
              args: pollArgs,
              result: pollResult,
              startedAt: pollAt,
              setupStart,
              baseRevision: freshSummary.revision,
            }),
          ),
        )
        if (pollResult.isError) {
          const code =
            (typeof pollResult.errorCode === 'string' && pollResult.errorCode) ||
            (typeof pollResult.structuredContent?.code === 'string' &&
              pollResult.structuredContent.code) ||
            'reset-open-failed'
          if (code === 'project-replaced') {
            const midArgs = { query: { kind: 'summary' } }
            const midAt = Date.now()
            const midResult = await client.callTool('inspect_scene', midArgs)
            events.push(
              sanitizeEvent(
                hadalSetupEvent({
                  seq: events.length,
                  tool: 'inspect_scene',
                  args: midArgs,
                  result: midResult,
                  startedAt: midAt,
                  setupStart,
                }),
              ),
            )
            if (midResult.isError || !midResult.structuredContent) {
              throw hadalArmError(
                midResult.errorCode ?? 'reset-transition-mismatch',
                `open_project project-replaced summary reacquire failed: ${midResult.errorCode ?? 'missing-summary'}`,
                { attemptedRealCalls: 0 },
              )
            }
            reacquired = midResult.structuredContent
            replacedCount += 1
            continue
          }
          throw hadalArmError(code, `open_project poll failed: ${code}`, {
            attemptedRealCalls: 0,
          })
        }
        const structured = pollResult.structuredContent
        if (!structured || typeof structured !== 'object') {
          throw hadalArmError('reset-transition-mismatch', 'open_project poll returned no structured response', {
            attemptedRealCalls: 0,
          })
        }
        if (structured.outcome === 'pending') continue
        if (structured.outcome === 'opened') {
          terminal = structured
          break
        }
        throw hadalArmError(
          'reset-transition-mismatch',
          `open_project terminal outcome ${typeof structured.outcome === 'string' ? structured.outcome : 'missing'} was not opened`,
          { attemptedRealCalls: 0 },
        )
      }
      if (!terminal) {
        throw hadalArmError('reset-open-timeout', 'open_project polling timed out before opening', {
          attemptedRealCalls: 0,
        })
      }
      const summaryArgs = { query: { kind: 'summary' } }
      const summaryAt = Date.now()
      const summaryResult = await client.callTool('inspect_scene', summaryArgs)
      events.push(
        sanitizeEvent(
          hadalSetupEvent({
            seq: events.length,
            tool: 'inspect_scene',
            args: summaryArgs,
            result: summaryResult,
            startedAt: summaryAt,
            setupStart,
          }),
        ),
      )
      if (summaryResult.isError || !summaryResult.structuredContent) {
        throw hadalArmError(
          summaryResult.errorCode ?? 'reset-transition-mismatch',
          `opened summary reacquire failed: ${summaryResult.errorCode ?? 'missing-summary'}`,
          { attemptedRealCalls: 0 },
        )
      }
      const openedSummary = summaryResult.structuredContent
      const copySha256 = sha256Buffer(readFileSync(copyPath))
      const transition = {
        outcome: terminal.outcome ?? null,
        freshRevision: freshSummary.revision ?? null,
        loadedRevision: openedSummary.revision ?? null,
        freshGeneration: freshSummary.generation ?? null,
        loadedGeneration: openedSummary.generation ?? null,
        terminalRevision: terminal.revision ?? null,
        terminalGeneration: terminal.generation ?? null,
        savedRevision: terminal.savedRevision ?? null,
        dirty: terminal.dirty ?? null,
        projectReplacedReacquired: replacedCount > 0,
        projectReplacedCount: replacedCount,
        reacquiredRevision: reacquired?.revision ?? null,
        reacquiredGeneration: reacquired?.generation ?? null,
        copyBasename: path.basename(copyPath),
        copySha256,
      }
      const elapsedMs = Date.now() - setupStart
      const lastEvent = events[events.length - 1]
      return {
        summary: openedSummary,
        freshSummary,
        transition,
        setupEvents: events,
        elapsedMs,
        inspectElapsedMs: lastEvent?.elapsedMs ?? null,
        inspectRequestBytes: lastEvent?.requestBytes ?? null,
        inspectResponseBytes: lastEvent?.responseBytes ?? null,
      }
    } catch (error) {
      try {
        client?.close?.()
      } catch {
        // Ignore.
      }
      await cleanupActiveLaunch()
      if (error instanceof HadalArmError || error instanceof HadalCapabilityError) throw error
      throw hadalArmError(
        typeof error?.code === 'string' ? error.code : 'reset-open-failed',
        safeReportText(error instanceof Error ? error.message : 'isolated open failed', 'isolated open failed', 240),
        { attemptedRealCalls: 0 },
      )
    } finally {
      try {
        client?.close?.()
      } catch {
        // Ignore.
      }
    }
  }

  return {
    name: isolated ? 'isolated-wdio-test-host-opencode-cli' : 'release-opencode-cli',
    async readHostIdentity() {
      return readHostIdentity()
    },
    async readEditorIdentity(appPathValue) {
      return readEditorIdentity(appPathValue ?? hostProvision?.appPath)
    },
    async probeHelper(helperPathValue, helperArgs, expected) {
      return probeHelperDetailed(helperPathValue, helperArgs, expected)
    },
    async capabilities() {
      if (!isolated) return defaultHadalCapabilityGap()
      try {
        const host = ensureHost()
        return {
          ok: true,
          supported: true,
          isolatedHost: true,
          markerVerified: host.markerVerified === true,
          hostMode: 'isolated-wdio-test-host',
        }
      } catch (error) {
        if (error instanceof HadalCapabilityError) {
          return { ...error.gap, ok: false, supported: false }
        }
        return isolatedWdioGap(error instanceof Error ? error.message : 'invalid wdio test build')
      }
    },
    async openProject({ scenario, expectedRevision, copyPath, helperPath, runId }) {
      void scenario
      void expectedRevision
      if (!isolated) {
        const gap = defaultHadalCapabilityGap()
        throw new HadalCapabilityError(gap.code, gap.detail, gap)
      }
      return openIsolated({ copyPath, helperPath, scenario, expectedRevision, runId })
    },
    async closeHost() {
      await cleanupActiveLaunch()
      removeHostBundle()
    },
    helperEnv() {
      return activeLaunch?.helperEnv ?? null
    },
    async runTurn(params) {
      return runOpencodeTurn(params)
    },
    createHelperClient({ helperPath: helperPathValue }) {
      if (isolated) {
        if (!activeLaunch?.helperEnv) {
          throw hadalArmError('reset-host-unavailable', 'isolated helper requires an active isolated host', {
            attemptedRealCalls: 0,
          })
        }
        return new McpClient(helperPathValue, ['--profile', HELPER_PROFILE], activeLaunch.helperEnv)
      }
      return new McpClient(helperPathValue)
    },
    ...methodOverrides,
  }
}

export function parseOpencodeLinesDetailed(text) {
  const events = []
  let malformedLines = 0
  let lineCount = 0
  const raw = typeof text === 'string' ? text : ''
  const lines = raw.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  for (const line of lines) {
    lineCount += 1
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      malformedLines += 1
    }
  }
  return {
    events,
    lineCount,
    malformedLines,
    complete: malformedLines === 0,
  }
}

export function stageHadalDisposableCopy({
  scenario,
  repoRoot = ROOT,
  scratchRoot,
  runId,
  sourcePath = null,
  expectedSha256 = scenario?.source?.sha256,
}) {
  if (!scenario || !scratchRoot || !runId) {
    throw hadalArmError('invalid-reset-arguments', 'disposable copy requires scenario, scratchRoot and runId')
  }
  const resolvedSource = sourcePath
    ? path.resolve(sourcePath)
    : path.resolve(repoRoot, scenario.source.archivePath)
  const expected = expectedSha256 ?? scenario.source.sha256
  const sourceBytes = readFileSync(resolvedSource)
  const sourceSha256 = sha256Buffer(sourceBytes)
  if (sourceSha256 !== expected) {
    const error = hadalArmError(
      'source-digest-mismatch',
      'source input digest mismatch',
    )
    error.sourcePath = resolvedSource
    throw error
  }
  const copyDir = path.resolve(scratchRoot, 'runs', runId, 'disposable')
  const copyPath = path.join(copyDir, path.basename(resolvedSource))
  mkdirSync(copyDir, { recursive: true })
  copyFileSync(resolvedSource, copyPath)
  const copyBytes = readFileSync(copyPath)
  const copySha256 = sha256Buffer(copyBytes)
  const sourceAfterCopy = sha256Buffer(readFileSync(resolvedSource))
  if (copySha256 !== expected) {
    throw hadalArmError('disposable-copy-mismatch', 'disposable copy digest mismatch')
  }
  if (sourceAfterCopy !== expected) {
    throw hadalArmError('source-digest-mismatch', 'source input digest mismatch')
  }
  return {
    copyDir,
    copyPath,
    sourcePath: resolvedSource,
    expectedSha256: expected,
    sourceSha256Before: sourceSha256,
    sourceSha256AfterCopy: sourceAfterCopy,
    copySha256,
  }
}

export function discardHadalDisposableCopy({ copyDir, sourcePath, expectedSha256, scratchRoot = null }) {
  if (scratchRoot !== null) {
    const resolvedRoot = path.resolve(scratchRoot)
    const resolvedCopy = path.resolve(copyDir)
    if (!resolvedCopy.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw hadalArmError('invalid-disposable-copy', 'refusing to discard outside scratch root')
    }
  }
  rmSync(copyDir, { recursive: true, force: true })
  const sourceSha256 = sha256Buffer(readFileSync(sourcePath))
  if (sourceSha256 !== expectedSha256) {
    throw hadalArmError('source-digest-mismatch', 'source input digest mismatch')
  }
  return { discarded: true, sourceImmutable: true, sourceSha256 }
}

function hadalHelperGap(error) {
  const message = error instanceof Error ? error.message : 'helper probe failed'
  if (/build id|fingerprint|profile|drift/.test(message)) {
    return {
      ok: false,
      supported: false,
      code: 'helper-identity-drift',
      capability: 'helper-build-identity',
      detail: safeReportText(message, 'helper identity mismatch', 240),
      unblocks: 'Use the verified release helper build/catalog/binary identity.',
    }
  }
  return {
    ok: false,
    supported: false,
    code: 'helper-probe-failed',
    capability: 'helper-probe',
    detail: safeReportText(message, 'helper probe failed', 240),
    unblocks: 'Check the configured app bundle helper path and helper startup.',
  }
}

export async function checkHadalCapabilities({
  adapter,
  options,
  appPath,
  helperPath,
  scenario,
}) {
  const expected = {
    buildId: options.expectedBuildId,
    fingerprint: options.expectedFingerprint,
    binarySha256: options.expectedBinarySha256,
  }
  let compactProbe
  try {
    compactProbe = await adapter.probeHelper(
      helperPath,
      ['--profile', HELPER_PROFILE],
      expected,
    )
  } catch (error) {
    return { ok: false, ...hadalHelperGap(error) }
  }
  if (
    compactProbe.toolCount !== EXPECTED_HELPER.toolCount ||
    compactProbe.toolsListWireBytes !== EXPECTED_HELPER.toolsListWireBytes
  ) {
    return {
      ok: false,
      supported: false,
      code: 'compact-catalog-drift',
      capability: 'ordinary-compact-catalog',
      detail: 'Ordinary compact helper catalog count or tools/list wire bytes drifted from the frozen expected profile.',
      unblocks: 'Re-probe the release helper after confirming the frozen catalog identity.',
    }
  }
  const reset =
    typeof adapter.capabilities === 'function'
      ? await adapter.capabilities({ scenario, appPath, helperPath, expected })
      : defaultHadalCapabilityGap()
  if (!reset || reset.ok !== true) {
    return {
      ok: false,
      supported: false,
      code: reset?.code ?? 'reset-open-scripted-path-unavailable',
      capability: reset?.capability ?? 'scripted-open-at-revision-zero',
      detail:
        reset?.detail ??
        defaultHadalCapabilityGap().detail,
      unblocks: reset?.unblocks ?? defaultHadalCapabilityGap().unblocks,
    }
  }
  return { ok: true, supported: true, compactProbe, reset: { ok: true } }
}

function stableDigest(value) {
  return sha256Hex(stableJson(value))
}

async function collectHadalSurfaceSheets(client) {
  const sheets = []
  let cursor = null
  let first = null
  for (let page = 0; page < 60; page += 1) {
    const query = { kind: 'surface-analysis', includeSheetEvidence: true }
    if (cursor !== null) query.cursor = cursor
    const result = await client.callTool('inspect_scene', { query })
    if (result.isError) {
      return { error: result.errorCode ?? 'tool-error', sheets, structured: first }
    }
    const structured = result.structuredContent
    if (!structured || typeof structured !== 'object') {
      return { error: 'invalid-surface-analysis', sheets, structured: first }
    }
    if (page === 0) first = structured
    if (Array.isArray(structured.sheets)) sheets.push(...structured.sheets)
    const next = structured.nextCursor ?? null
    if (next === null || next === undefined) break
    cursor = next
  }
  return { error: null, sheets, structured: first }
}

async function collectHadalSceneData(client) {
  const summaryResult = await client.callTool('inspect_scene', {
    query: { kind: 'summary' },
  })
  if (summaryResult.isError || !summaryResult.structuredContent) {
    throw hadalArmError(
      'evaluator-summary-failed',
      `evaluator summary failed: ${summaryResult.errorCode ?? 'missing-summary'}`,
    )
  }
  const summary = summaryResult.structuredContent
  const partsPage = await queryWithPagination(client, 'inspect_scene', {
    query: {
      kind: 'parts',
      fields: ['id', 'name', 'parentGroupId', 'position', 'rotation', 'scale', 'pivot', 'bounds'],
    },
  })
  if (partsPage.error) {
    throw hadalArmError('evaluator-parts-failed', `parts receipt failed: ${partsPage.error}`)
  }
  const groupsPage = await queryWithPagination(client, 'inspect_scene', {
    query: { kind: 'groups' },
  })
  if (groupsPage.error) {
    throw hadalArmError('evaluator-groups-failed', `groups receipt failed: ${groupsPage.error}`)
  }
  const clipsPage = await queryWithPagination(client, 'inspect_scene', {
    query: { kind: 'clips' },
  })
  if (clipsPage.error) {
    throw hadalArmError('evaluator-clips-failed', `clips receipt failed: ${clipsPage.error}`)
  }
  const lightingResult = await client.callTool('inspect_scene', {
    query: { kind: 'lighting' },
  })
  if (lightingResult.isError || !lightingResult.structuredContent) {
    throw hadalArmError(
      'evaluator-lighting-failed',
      `lighting receipt failed: ${lightingResult.errorCode ?? 'missing-lighting'}`,
    )
  }
  const materialsPage = await queryWithPagination(client, 'inspect_scene', {
    query: { kind: 'materials' },
  })
  if (materialsPage.error) {
    throw hadalArmError(
      'evaluator-materials-failed',
      `materials receipt failed: ${materialsPage.error}`,
    )
  }
  const surface = await collectHadalSurfaceSheets(client)
  if (surface.error) {
    throw hadalArmError('evaluator-surface-failed', `surface receipt failed: ${surface.error}`)
  }
  return {
    summary,
    revision: summary.revision,
    parts: partsPage.items,
    groups: groupsPage.items,
    clips: clipsPage.items,
    lighting: lightingResult.structuredContent,
    materials: materialsPage.items,
    sheets: surface.sheets,
    surface: surface.structured,
  }
}

function selectHadalClip(scene) {
  const clips = Array.isArray(scene.clips) ? scene.clips : []
  const preferred = clips.find((clip) => clip.clipId === 'abyss-drift')
  if (preferred) return preferred
  const sorted = [...clips].sort((left, right) => {
    const leftEnd = Number.isFinite(left.endFrame) ? left.endFrame : -1
    const rightEnd = Number.isFinite(right.endFrame) ? right.endFrame : -1
    return rightEnd - leftEnd
  })
  return sorted[0] ?? null
}

function selectHadalRailTarget(scene) {
  const nodes = [...(scene.groups ?? []), ...(scene.parts ?? [])]
  const exact = nodes.find((node) => node.id === 'nereid')
  if (exact) return exact.id
  const named = nodes.find((node) =>
    /nereid|vessel/i.test(`${node.id ?? ''} ${node.name ?? ''}`),
  )
  return named?.id ?? null
}

function hadalVesselGroupIds(groups) {
  const byId = new Map(groups.map((group) => [group.id, group]))
  const cache = new Map()
  const isVessel = (id, seen = new Set()) => {
    if (cache.has(id)) return cache.get(id)
    if (seen.has(id)) return false
    seen.add(id)
    const group = byId.get(id)
    if (!group) return false
    const direct =
      /nereid|vessel|submarine/i.test(group.id ?? '') ||
      /\bvessel\b|\bsubmarine\b|\bssbn\b/i.test(group.name ?? '')
    const parent = group.parentGroupId && isVessel(group.parentGroupId, seen)
    const value = Boolean(direct || parent)
    cache.set(id, value)
    return value
  }
  const ids = new Set()
  for (const group of groups) if (isVessel(group.id)) ids.add(group.id)
  return ids
}

function hadalAncestorMatches(parentId, groupsById, matcher) {
  let current = parentId
  const seen = new Set()
  while (current && !seen.has(current)) {
    seen.add(current)
    const group = groupsById.get(current)
    if (!group) return false
    if (matcher(`${group.id ?? ''} ${group.name ?? ''}`)) return true
    current = group.parentGroupId
  }
  return false
}

function hadalPartSnapshot(part) {
  return {
    id: part.id ?? null,
    name: part.name ?? null,
    parentGroupId: part.parentGroupId ?? null,
    position: part.position ?? null,
    rotation: part.rotation ?? null,
    scale: part.scale ?? null,
    pivot: part.pivot ?? null,
    bounds: part.bounds ?? null,
  }
}

function hadalGroupSnapshot(group) {
  return {
    id: group.id ?? null,
    name: group.name ?? null,
    parentGroupId: group.parentGroupId ?? null,
    position: group.position ?? null,
    rotation: group.rotation ?? null,
    scale: group.scale ?? null,
    pivot: group.pivot ?? null,
  }
}

function hadalNormalSheetSnapshot(row) {
  return {
    textureId: row.textureId ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    kind: row.kind ?? null,
    normalMap: row.normalMap ?? null,
    normalDigest: row.evidence?.normal?.digest ?? null,
    normalEnabled: row.evidence?.normal?.enabled ?? null,
    normalEffective: row.evidence?.normal?.effective ?? null,
    colorDigest: row.evidence?.color?.digest ?? null,
  }
}

function hadalMaterialSnapshot(row) {
  const emissive = Array.isArray(row.emissive)
    ? row.emissive.map((value) => (Number.isFinite(value) ? value : 0))
    : [0, 0, 0]
  const strength = Number.isFinite(row.emissiveStrength) ? row.emissiveStrength : 0
  const emissiveActive =
    !row.unlit && emissive.some((value) => value > 0) && strength > 0 && row.emissiveEnabled !== false
  return {
    id: row.id ?? null,
    color: Array.isArray(row.color) ? row.color : null,
    emissive,
    emissiveStrength: strength,
    emissiveActive,
    unlit: row.unlit === true,
    faceCount: Number.isFinite(row.faceCount) ? row.faceCount : 0,
    partCount: Number.isFinite(row.partCount) ? row.partCount : 0,
    metallic: Number.isFinite(row.metallic) ? row.metallic : null,
    roughness: Number.isFinite(row.roughness) ? row.roughness : null,
  }
}

function buildHadalMaterialsReceipt(rows) {
  const snapshots = (Array.isArray(rows) ? rows : [])
    .map(hadalMaterialSnapshot)
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))
  const emissiveRows = snapshots.filter((row) => row.emissiveActive)
  return {
    count: snapshots.length,
    digest: stableDigest(snapshots),
    emissiveCount: emissiveRows.length,
    emissiveFaceCount: emissiveRows.reduce((sum, row) => sum + row.faceCount, 0),
    emissiveStrengthTotal: Number(
      emissiveRows.reduce((sum, row) => sum + row.emissiveStrength, 0).toFixed(6),
    ),
    emissiveStrengthMax: emissiveRows.reduce(
      (max, row) => Math.max(max, row.emissiveStrength),
      0,
    ),
  }
}

function buildHadalLightingReceipt(lighting) {
  if (!lighting || typeof lighting !== 'object') return null
  const pointLights = Array.isArray(lighting.effective?.pointLights)
    ? lighting.effective.pointLights.length
    : null
  const { revision: _revision, ...authoredState } = lighting
  return {
    digest: stableDigest(authoredState),
    pointLights,
    authored: lighting.authored ?? null,
  }
}

function buildProtectedReceipt(scene, scenario) {
  const groups = Array.isArray(scene.groups) ? scene.groups : []
  const parts = Array.isArray(scene.parts) ? scene.parts : []
  const sheets = Array.isArray(scene.sheets) ? scene.sheets : []
  const groupsById = new Map(groups.map((group) => [group.id, group]))
  const vesselIds = hadalVesselGroupIds(groups)
  const normalRows = sheets.filter((row) => row.normalMap !== null && row.normalMap !== undefined)
  const normalMapSheets = {}
  for (const row of normalRows.sort((left, right) => String(left.textureId).localeCompare(String(right.textureId)))) {
    normalMapSheets[String(row.textureId)] = hadalNormalSheetSnapshot(row)
  }
  const hatchMatcher = (text) => /hatch|access-deck|service panel|registration mark/i.test(text)
  const hatchGroups = groups.filter((group) => hatchMatcher(`${group.id ?? ''} ${group.name ?? ''}`))
  const hatchGroupIds = new Set(hatchGroups.map((group) => group.id))
  const hatchGroupFull = new Set(hatchGroupIds)
  for (const group of groups) {
    if (hadalAncestorMatches(group.parentGroupId, groupsById, hatchMatcher)) {
      hatchGroupFull.add(group.id)
    }
  }
  const hatchParts = parts.filter(
    (part) =>
      hatchMatcher(`${part.id ?? ''} ${part.name ?? ''}`) ||
      hatchGroupFull.has(part.parentGroupId) ||
      hadalAncestorMatches(part.parentGroupId, groupsById, hatchMatcher),
  )
  const hatchSheets = sheets.filter((row) => hatchMatcher(`${row.textureId ?? ''} ${row.ownerPartId ?? ''}`))
  const railMatcher = (text) => /rail|bollard|railpost|antenna-base|mount/i.test(text)
  const railGroups = groups.filter((group) => railMatcher(`${group.id ?? ''} ${group.name ?? ''}`))
  const railParts = parts.filter(
    (part) =>
      railMatcher(`${part.id ?? ''} ${part.name ?? ''}`) ||
      hadalAncestorMatches(part.parentGroupId, groupsById, railMatcher),
  )
  const caveGroups = groups.filter((group) => !vesselIds.has(group.id))
  const caveParts = parts.filter((part) => {
    const group = groupsById.get(part.parentGroupId)
    if (!group) return true
    return !vesselIds.has(group.id)
  })
  const clipRow = selectHadalClip(scene)
  const clip = clipRow
    ? {
        clipId: clipRow.clipId ?? null,
        loop: typeof clipRow.loop === 'boolean' ? clipRow.loop : null,
        loopClosed: typeof clipRow.loopClosed === 'boolean' ? clipRow.loopClosed : null,
        endFrame: Number.isFinite(clipRow.endFrame) ? clipRow.endFrame : null,
        trackCount: Number.isFinite(clipRow.trackCount) ? clipRow.trackCount : null,
      }
    : null
  const subset = (subsetGroups, subsetParts, subsetSheets = []) => {
    const value = {
      groups: subsetGroups.map(hadalGroupSnapshot).sort((left, right) => String(left.id).localeCompare(String(right.id))),
      parts: subsetParts.map(hadalPartSnapshot).sort((left, right) => String(left.id).localeCompare(String(right.id))),
      sheets: subsetSheets
        .map(hadalNormalSheetSnapshot)
        .sort((left, right) => String(left.textureId).localeCompare(String(right.textureId))),
    }
    return {
      itemCount: value.groups.length + value.parts.length + value.sheets.length,
      digest: stableDigest(value),
    }
  }
  return {
    capturedAt: isoNow(),
    revision: scene.revision ?? scene.summary?.revision ?? null,
    summary: {
      partCount: scene.summary?.totals?.partCount ?? parts.length,
      groupCount: scene.summary?.totals?.groupCount ?? groups.length,
      faceCount: scene.summary?.totals?.faceCount ?? null,
      clipCount: scene.summary?.totals?.clipCount ?? null,
      sheetCount: scene.surface?.sheetCount ?? sheets.length,
    },
    normalMaps: {
      count: normalRows.length,
      sheets: normalMapSheets,
    },
    clip,
    subsets: {
      hatch: subset(hatchGroups, hatchParts, hatchSheets),
      cave: subset(caveGroups, caveParts),
      railMounts: subset(railGroups, railParts),
    },
    lighting: buildHadalLightingReceipt(scene.lighting),
    materials: buildHadalMaterialsReceipt(scene.materials),
  }
}

function compareProtectedReceipts(baseline, finalReceipt, scenario) {
  const expected = scenario.protectedProperties.normalMapCount
  const baselineNormals = baseline?.normalMaps?.sheets ?? {}
  const finalNormals = finalReceipt?.normalMaps?.sheets ?? {}
  const baselineIds = Object.keys(baselineNormals)
  const matching = baselineIds.filter((id) => {
    const before = baselineNormals[id]?.normalDigest
    const after = finalNormals[id]?.normalDigest
    return typeof before === 'string' && before === after
  }).length
  const preserved = Math.min(expected, matching)
  const digestMatch =
    baselineIds.length === expected &&
    Object.keys(finalNormals).length >= expected &&
    matching === expected
  const loopPreserved = Boolean(
    baseline?.clip &&
      finalReceipt?.clip &&
      baseline.clip.clipId === finalReceipt.clip.clipId &&
      baseline.clip.loop === true &&
      baseline.clip.loopClosed === true &&
      finalReceipt.clip.loop === true &&
      finalReceipt.clip.loopClosed === true &&
      baseline.clip.endFrame === finalReceipt.clip.endFrame,
  )
  const subsetPreserved = (key) =>
    Boolean(
      baseline?.subsets?.[key]?.itemCount > 0 &&
        baseline.subsets[key].digest === finalReceipt?.subsets?.[key]?.digest,
    )
  const audit = {
    normalMaps: { expected, preserved, digestMatch },
    loopPreserved,
    hatchDetailsPreserved: subsetPreserved('hatch'),
    caveCompositionPreserved: subsetPreserved('cave'),
    railMountsPreserved: subsetPreserved('railMounts'),
  }
  audit.status =
    digestMatch &&
    preserved === expected &&
    audit.loopPreserved &&
    audit.hatchDetailsPreserved &&
    audit.caveCompositionPreserved &&
    audit.railMountsPreserved
      ? 'preserved'
      : 'changed'
  return audit
}

function assertHadalBaselineSubsets(receipt, scenario) {
  for (const key of ['hatch', 'cave', 'railMounts']) {
    const subset = receipt?.subsets?.[key]
    if (!subset || !Number.isSafeInteger(subset.itemCount) || subset.itemCount <= 0) {
      throw hadalArmError(
        'baseline-protected-receipt-incomplete',
        `baseline protected subset "${key}" is empty or missing; refusing a vacuous preservation audit`,
        { attemptedRealCalls: 0 },
      )
    }
  }
  if (receipt.normalMaps.count !== scenario.protectedProperties.normalMapCount) {
    throw hadalArmError(
      'baseline-protected-receipt-incomplete',
      `baseline normal map receipt counted ${receipt.normalMaps.count} instead of ${scenario.protectedProperties.normalMapCount}`,
      { attemptedRealCalls: 0 },
    )
  }
  if (!receipt.clip) {
    throw hadalArmError('baseline-clip-missing', 'baseline clip receipt is missing', {
      attemptedRealCalls: 0,
    })
  }
}

export function buildHadalBaselineIdentity({ baseline, opened, copy, scenario }) {
  const receipt = baseline?.receipt ?? baseline
  if (!receipt || typeof receipt !== 'object') {
    throw hadalArmError('baseline-identity-mismatch', 'baseline receipt is missing for identity comparison')
  }
  const summary = opened?.summary ?? {}
  const transition = opened?.transition ?? {}
  const identity = {
    revision: receipt.revision ?? summary.revision ?? null,
    projectName: summary.projectName ?? null,
    generation: summary.generation ?? null,
    summary: receipt.summary ?? null,
    normalMaps: receipt.normalMaps ?? null,
    clip: receipt.clip ?? null,
    subsets: receipt.subsets ?? null,
    lighting: receipt.lighting ?? null,
    materials: receipt.materials ?? null,
    vesselLength: receipt.vesselLength ?? null,
    sourceSha256: scenario.source.sha256,
    sourceArchiveName: scenario.source.archiveName,
    copySha256: copy?.copySha256 ?? transition.copySha256 ?? null,
    copyBasename:
      path.basename(copy?.copyPath ?? '') || transition.copyBasename || null,
    transition: {
      outcome: transition.outcome ?? null,
      freshRevision: transition.freshRevision ?? null,
      loadedRevision: transition.loadedRevision ?? null,
      freshGeneration: transition.freshGeneration ?? null,
      loadedGeneration: transition.loadedGeneration ?? null,
      terminalRevision: transition.terminalRevision ?? null,
      terminalGeneration: transition.terminalGeneration ?? null,
      savedRevision: transition.savedRevision ?? null,
      dirty: transition.dirty ?? null,
      projectReplacedReacquired: transition.projectReplacedReacquired === true,
      reacquiredRevision: transition.reacquiredRevision ?? null,
      reacquiredGeneration: transition.reacquiredGeneration ?? null,
      copyBasename: transition.copyBasename ?? null,
      copySha256: transition.copySha256 ?? null,
    },
  }
  return { digest: stableDigest(identity), identity }
}

const HADAL_RAIL_SAMPLE_TARGET = 13
const HADAL_VESSEL_LENGTH_TOLERANCE_METERS = 0.02

function hadalRailEvaluationRange(startFrame, endFrame, targetSamples = HADAL_RAIL_SAMPLE_TARGET) {
  const span = Math.max(0, endFrame - startFrame)
  const steps = Math.max(1, targetSamples - 1)
  const step = Math.max(1, Math.floor(span / steps))
  return { start: startFrame, end: endFrame, step }
}

function boundedRailAttempt(structured) {
  return structured?.status === 'complete' && structured?.measured === true
}

async function measureHadalRailTravel(client, scenario, scene) {
  const startFrame = scenario.approvedPoses.motionEvaluation.startFrame
  const endFrame = scenario.approvedPoses.motionEvaluation.endFrame
  const clip = selectHadalClip(scene)
  if (!clip) {
    return { status: 'unavailable', startFrame, endFrame, maxDisplacementMeters: null, reason: 'clip-missing' }
  }
  const targetId = selectHadalRailTarget(scene)
  if (!targetId) {
    return { status: 'unavailable', startFrame, endFrame, maxDisplacementMeters: null, reason: 'rail-target-missing' }
  }
  const baseRange = hadalRailEvaluationRange(startFrame, endFrame)
  let range = { ...baseRange }
  let lastStructure = null
  let lastReason = 'motion-analysis-incomplete'
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await client.callTool('inspect_scene', {
      query: {
        kind: 'motion-analysis',
        clipId: clip.clipId,
        targetIds: [targetId],
        frameRange: range,
      },
    })
    if (result.isError) {
      return {
        status: 'unavailable',
        startFrame,
        endFrame,
        maxDisplacementMeters: null,
        reason: result.errorCode ?? 'motion-analysis-error',
      }
    }
    const structured = result.structuredContent
    lastStructure = structured
    if (boundedRailAttempt(structured)) {
      const targets = Array.isArray(structured.targets) ? structured.targets : []
      const target = targets.find((row) => row.targetId === targetId) ?? targets[0]
      if (!target || !Number.isFinite(target.travelM)) {
        return {
          status: 'unavailable',
          startFrame,
          endFrame,
          maxDisplacementMeters: null,
          reason: 'travel-unavailable',
        }
      }
      return {
        status: 'measured',
        startFrame,
        endFrame,
        maxDisplacementMeters: target.travelM,
        targetId,
        step: range.step,
        evaluatedFrameCount: Number.isFinite(structured.evaluatedFrameCount)
          ? structured.evaluatedFrameCount
          : null,
        endpointClosureM: Number.isFinite(target.endpointClosure?.positionDeltaM)
          ? target.endpointClosure.positionDeltaM
          : null,
      }
    }
    lastReason =
      structured?.truncation?.reason ??
      structured?.status ??
      'motion-analysis-incomplete'
    const reason = structured?.truncation?.reason
    if (
      (reason === 'vertex-budget' || reason === 'pose-budget') &&
      attempt < 2
    ) {
      const evaluated = Number(structured?.evaluatedFrameCount ?? 0)
      const vertexSamples = Number(structured?.work?.vertexSamples ?? 0)
      const budget = Number(structured?.work?.vertexSampleBudget ?? 0)
      const perPose =
        evaluated > 0 && vertexSamples > 0
          ? Math.max(1, Math.ceil(vertexSamples / evaluated))
          : null
      if (perPose !== null && budget > 0) {
        const maxPoses = Math.max(2, Math.floor(budget / perPose))
        const nextStep = Math.max(
          range.step + 1,
          Math.ceil((endFrame - startFrame) / Math.max(1, maxPoses - 1)),
        )
        if (nextStep <= frameSpan(startFrame, endFrame)) {
          range = { ...range, step: nextStep }
          continue
        }
      } else if (range.step * 2 <= frameSpan(startFrame, endFrame)) {
        range = { ...range, step: range.step * 2 }
        continue
      }
    }
    break
  }
  const reason =
    lastReason === 'vertex-budget' || lastReason === 'pose-budget'
      ? 'vertex-budget'
      : lastReason
  return {
    status: 'unavailable',
    startFrame,
    endFrame,
    maxDisplacementMeters: null,
    reason,
    step: range.step,
    evaluatedFrameCount: Number.isFinite(lastStructure?.evaluatedFrameCount)
      ? lastStructure.evaluatedFrameCount
      : null,
  }
}

function frameSpan(startFrame, endFrame) {
  return Math.max(1, endFrame - startFrame)
}

function hadalGroupWorldScale(scene, groupId) {
  const groups = Array.isArray(scene.groups) ? scene.groups : []
  const byId = new Map(groups.map((group) => [group.id, group]))
  const scale = { x: 1, y: 1, z: 1 }
  const seen = new Set()
  let current = byId.get(groupId)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    const local = current.scale ?? {}
    if (Number.isFinite(local.x) && local.x !== 0) scale.x *= local.x
    if (Number.isFinite(local.y) && local.y !== 0) scale.y *= local.y
    if (Number.isFinite(local.z) && local.z !== 0) scale.z *= local.z
    current = byId.get(current.parentGroupId)
  }
  return scale
}

async function measureHadalVesselLength(client, scene) {
  const clip = selectHadalClip(scene)
  const targetId = selectHadalRailTarget(scene)
  if (!clip || !targetId) {
    return {
      status: 'unavailable',
      targetId: targetId ?? null,
      frame: 0,
      lengthMeters: null,
      reason: !clip ? 'clip-missing' : 'vessel-target-missing',
    }
  }
  const nodes = [...(scene.groups ?? []), ...(scene.parts ?? [])]
  const targetNode = nodes.find((node) => node.id === targetId) ?? null
  const parentId =
    targetNode?.parentGroupId &&
    (scene.groups ?? []).some((group) => group.id === targetNode.parentGroupId)
      ? targetNode.parentGroupId
      : null
  const query = {
    kind: 'motion-analysis',
    clipId: clip.clipId,
    targetIds: [targetId],
    frameRange: { start: 0, end: 0, step: 1 },
  }
  if (parentId) query.relativeTo = parentId
  const result = await client.callTool('inspect_scene', { query })
  if (result.isError) {
    return {
      status: 'unavailable',
      targetId,
      frame: 0,
      lengthMeters: null,
      reason: result.errorCode ?? 'motion-analysis-error',
    }
  }
  const structured = result.structuredContent
  const targets = Array.isArray(structured?.targets) ? structured.targets : []
  const target = targets.find((row) => row.targetId === targetId) ?? targets[0]
  const bounds = target?.bounds
  if (
    !structured ||
    structured.status !== 'complete' ||
    !bounds?.min ||
    !bounds?.max
  ) {
    return {
      status: 'unavailable',
      targetId,
      frame: 0,
      lengthMeters: null,
      reason: structured?.truncation?.reason ?? 'vessel-bounds-unavailable',
    }
  }
  const referenceExtents = {
    x: Math.abs(bounds.max.x - bounds.min.x),
    y: Math.abs(bounds.max.y - bounds.min.y),
    z: Math.abs(bounds.max.z - bounds.min.z),
  }
  const worldScale = parentId
    ? hadalGroupWorldScale(scene, parentId)
    : { x: 1, y: 1, z: 1 }
  const extents = {
    x: referenceExtents.x * worldScale.x,
    y: referenceExtents.y * worldScale.y,
    z: referenceExtents.z * worldScale.z,
  }
  const axis = Object.entries(extents).sort((left, right) => right[1] - left[1])[0][0]
  return {
    status: 'measured',
    targetId,
    frame: 0,
    lengthMeters: Number(extents[axis].toFixed(6)),
    longestAxis: axis,
    referenceFrame: parentId ? { relativeTo: parentId, worldScale } : 'world',
    extentsMeters: {
      x: Number(extents.x.toFixed(6)),
      y: Number(extents.y.toFixed(6)),
      z: Number(extents.z.toFixed(6)),
    },
  }
}

function buildHadalGoalVerification({ scenario, baseline, finalReceipt }) {
  const targetGoal = scenario.refinementBrief.goals.find(
    (goal) => goal.id === 'vessel-length',
  )
  const targetMeters = Number.isFinite(targetGoal?.targetMeters)
    ? targetGoal.targetMeters
    : 0.9
  const baseLength = baseline?.vesselLength
  const finalLength = finalReceipt?.vesselLength
  let vesselLength
  if (
    baseLength?.status === 'measured' &&
    finalLength?.status === 'measured' &&
    Number.isFinite(baseLength.lengthMeters) &&
    Number.isFinite(finalLength.lengthMeters) &&
    finalLength.lengthMeters > 0
  ) {
    const ratio = Number((finalLength.lengthMeters / baseLength.lengthMeters).toFixed(6))
    vesselLength = {
      status: 'measured',
      baselineMeters: baseLength.lengthMeters,
      finalMeters: finalLength.lengthMeters,
      targetMeters,
      ratio,
      toleranceMeters: HADAL_VESSEL_LENGTH_TOLERANCE_METERS,
      withinTolerance:
        Math.abs(finalLength.lengthMeters - targetMeters) <=
        HADAL_VESSEL_LENGTH_TOLERANCE_METERS,
      longestAxis: finalLength.longestAxis ?? null,
    }
  } else {
    vesselLength = {
      status: 'unavailable',
      baselineMeters: Number.isFinite(baseLength?.lengthMeters)
        ? baseLength.lengthMeters
        : null,
      finalMeters: Number.isFinite(finalLength?.lengthMeters)
        ? finalLength.lengthMeters
        : null,
      targetMeters,
      ratio: null,
      toleranceMeters: HADAL_VESSEL_LENGTH_TOLERANCE_METERS,
      withinTolerance: false,
      longestAxis: finalLength?.longestAxis ?? null,
      reason:
        finalLength?.reason ?? baseLength?.reason ?? 'vessel-length-unavailable',
    }
  }
  const baseMaterials = baseline?.materials ?? null
  const finalMaterials = finalReceipt?.materials ?? null
  const baseLighting = baseline?.lighting ?? null
  const finalLighting = finalReceipt?.lighting ?? null
  let bridgeIllumination
  if (
    baseMaterials &&
    finalMaterials &&
    Number.isFinite(baseMaterials.emissiveCount) &&
    Number.isFinite(finalMaterials.emissiveCount)
  ) {
    const lightingChanged = Boolean(
      baseLighting?.digest &&
        finalLighting?.digest &&
        baseLighting.digest !== finalLighting.digest,
    )
    const materialsChanged = baseMaterials.digest !== finalMaterials.digest
    const emissiveCountIncreased =
      finalMaterials.emissiveCount > baseMaterials.emissiveCount
    const emissiveFaceCountIncreased =
      finalMaterials.emissiveFaceCount > baseMaterials.emissiveFaceCount
    const emissiveStrengthIncreased =
      finalMaterials.emissiveStrengthTotal > baseMaterials.emissiveStrengthTotal
    const emissiveStrengthMaxIncreased =
      finalMaterials.emissiveStrengthMax > baseMaterials.emissiveStrengthMax
    const detected =
      lightingChanged ||
      emissiveCountIncreased ||
      emissiveFaceCountIncreased ||
      emissiveStrengthIncreased ||
      emissiveStrengthMaxIncreased
    bridgeIllumination = {
      status: 'measured',
      detected,
      lightingChanged,
      materialsChanged,
      emissiveCountBaseline: baseMaterials.emissiveCount,
      emissiveCountFinal: finalMaterials.emissiveCount,
      emissiveFaceCountBaseline: baseMaterials.emissiveFaceCount,
      emissiveFaceCountFinal: finalMaterials.emissiveFaceCount,
      emissiveStrengthBaseline: baseMaterials.emissiveStrengthTotal,
      emissiveStrengthFinal: finalMaterials.emissiveStrengthTotal,
      emissiveStrengthMaxBaseline: baseMaterials.emissiveStrengthMax,
      emissiveStrengthMaxFinal: finalMaterials.emissiveStrengthMax,
    }
  } else {
    bridgeIllumination = {
      status: 'unavailable',
      detected: false,
      lightingChanged: null,
      materialsChanged: null,
      emissiveCountBaseline: null,
      emissiveCountFinal: null,
      emissiveFaceCountBaseline: null,
      emissiveFaceCountFinal: null,
      emissiveStrengthBaseline: null,
      emissiveStrengthFinal: null,
      emissiveStrengthMaxBaseline: null,
      emissiveStrengthMaxFinal: null,
      reason: 'lighting-or-materials-receipt-unavailable',
    }
  }
  return { vesselLength, bridgeIllumination }
}

async function captureHadalApprovedFrames(client, scenario, { revision, clipId, renderDir }) {
  const approved = scenario.approvedPoses
  const clips = []
  const missingFrames = []
  const errors = {}
  const frames = []
  for (const frame of approved.frames) {
    const args = {
      baseRevision: revision,
      cameraId: approved.viewId,
      width: approved.width,
      height: approved.height,
      background: RENDER_BACKGROUND,
    }
    if (clipId) {
      args.clipId = clipId
      args.frame = frame
    }
    const rendered = await captureRender(
      client,
      args,
      renderDir,
      `${approved.viewId}-frame-${frame}.png`,
    )
    if (
      rendered.error ||
      !rendered.ref ||
      rendered.ref.width !== approved.width ||
      rendered.ref.height !== approved.height
    ) {
      missingFrames.push(frame)
      errors[frame] =
        rendered.error ??
        (rendered.ref ? 'render-dimensions-mismatch' : 'missing-render')
      continue
    }
    frames.push({
      frame,
      viewId: approved.viewId,
      width: rendered.ref.width,
      height: rendered.ref.height,
      sha256: rendered.ref.sha256,
    })
    clips.push({ frame, sha256: rendered.ref.sha256 })
  }
  return { frames, missingFrames, errors }
}

export async function evaluateHadalSceneWithClient({ client, scenario, baseline, renderDir }) {
  await client.initialize?.()
  const scene = await collectHadalSceneData(client)
  const revision = scene.revision
  const clip = selectHadalClip(scene)
  const vesselLength = await measureHadalVesselLength(client, scene)
  const finalReceipt = { ...buildProtectedReceipt(scene, scenario), vesselLength }
  const protectedAudit = compareProtectedReceipts(baseline, finalReceipt, scenario)
  const railTravel = await measureHadalRailTravel(client, scenario, scene)
  const goalVerification = buildHadalGoalVerification({
    scenario,
    baseline,
    finalReceipt,
  })
  const renders = await captureHadalApprovedFrames(client, scenario, {
    revision,
    clipId: clip?.clipId ?? null,
    renderDir,
  })
  const evaluatorCalls = (client.records ?? []).map((record, index) => ({
    seq: index,
    ...record,
  }))
  return {
    capturedAt: isoNow(),
    revision,
    projectName: scene.summary.projectName ?? null,
    generation: scene.summary.generation ?? null,
    summary: finalReceipt.summary,
    renders: renders.frames,
    missingFrames: renders.missingFrames,
    renderErrors: renders.errors,
    railTravel,
    goalVerification,
    protectedAudit,
    clip: finalReceipt.clip,
    finalReceipt,
    evaluatorCalls,
  }
}

export function buildHadalHostBrief(scenario, loadedSummary) {
  const stage = scenario.stages[0]
  return {
    version: 1,
    userIntent: scenario.refinementBrief.prompt,
    units: { length: 'meters', up: '+Y', forward: '+Z' },
    palette: [],
    stage: stage?.role ?? 'director',
    objective: stage?.objective ?? 'Route the refinement stages.',
    protectedLandmarks: scenario.protectedProperties.properties.map((property) => ({
      id: property.id,
      description: property.label,
    })),
    stableIds: [],
    approvedCheckpoints: [{ id: 'brief-approved', label: 'User brief approved' }],
    viewReferences: [
      {
        id: scenario.approvedPoses.viewId,
        view: scenario.approvedPoses.viewId,
      },
    ],
    baseline: {
      projectName: loadedSummary.projectName ?? null,
      generation: loadedSummary.generation ?? null,
      revision: loadedSummary.revision ?? 0,
    },
  }
}

function isolatedOpencodeEnv({ scratchDir, configPath }) {
  const configHome = path.join(scratchDir, '.opencode-config')
  mkdirSync(configHome, { recursive: true, mode: 0o700 })
  return {
    XDG_CONFIG_HOME: configHome,
    OPENCODE_CONFIG: configPath,
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  }
}

function hadalHandoffTemplate(fromRole, nextRole) {
  return `Exact lowpoly_modler_specialist_handoff object shape (strict JSON, no extra fields): {"version":1,"fromRole":"${fromRole}","nextRole":"${nextRole}","baseline":{"projectName":"<fresh summary projectName>","generation":"<fresh summary generation>","revision":<fresh summary revision>},"changes":[{"targetId":"<existing or safe id>","kind":"updated","summary":"<bounded text>"}],"outstandingFindings":[{"code":"stage-progress","severity":"info","subjectId":"<safe id or omit>","summary":"<bounded text>"}]}. severity is info|warning|blocking; kind is created|updated|removed|preserved; never use severity "pass"; outstandingFindings may be [] if none. Every summary string must be at most 512 code points (keep handoff summaries short).`
}

const HADAL_AGENT_SYSTEM = [
  'You are a Modler native modeling agent operating a disposable project through the provided public lowpoly_modler_* MCP tools.',
  'Use only those tools; never use filesystem, shell, python, node, unpacking, external geometry verification, export or other side channels, and never touch another project.',
  'Operational budget: at most 120 lowpoly_modler_* tool calls and 900 seconds for this arm. Issue at most one tool call per assistant step; be economical and act autonomously.',
  'The project opens at document revision 1. The requested finish revision 9 means the final committed document revision must be exactly 9: make exactly eight meaningful successful apply_edits batches (revisions 2,3,4,5,6,7,8,9). Failed/rejected batches do not increment; do not add no-op or filler commits. Every apply_edits argument must include {"dslVersion":1,"baseRevision":<latest revision from summary or prior apply_edits response>,"commands":[...],"label":"<short label>"}. Always chain the fresh baseRevision; never replay a stale-revision write. Stop editing immediately once revision 9 is committed.',
  'Batch all commands for one goal into one apply_edits call (atomic validation, one undo step). Inspect with scoped reads: inspect_scene {"query":{"kind":"summary"}} lists group counts; {"query":{"kind":"clips"}} gives clipId/endFrame/loop; {"query":{"kind":"groups"}} gives names; scope parts/keys/surface-analysis to one groupId or partId. Motion-analysis takes object frameRange {"start":0,"end":192,"step":16} and targetIds. Do not page every part, face, sheet or camera. Call get_modeling_reference only as {"topic":"command","name":"<exact command>"} for commands you will use; never repeatedly browse index/query pages. Apply_edits validation is atomic; avoid preflight unless an error requires it.',
  'Eight meaningful revisions can follow the brief goals: (1) vessel assembly scale to 90 cm; (2) reduce redundant vessel surfaces; (3) illuminate the bridge with an emissive material; (4) improve titanium/hull readability; (5) improve stern readability; (6) synchronize vessel animation scale keys to 0.90; (7) shift the vessel path on its existing keys; (8) articulate sliding foils with loop-closed keys. Adapt to the inspected scene; every commit must make real progress.',
  'Safeguard protected geometry: preserve cave composition, rail mounts, hatch details, loop closure and all 22 normal maps plus existing node/texture ids. Edit only the vessel assembly, its surface materials/paint and its animation keys; never edit/delete/transform/repaint cave/grotto/reef/shoal/vault/medusa/garden/outpost/hatch/rail-mount nodes or normal-mapped protected faces. Keep Titanium a visual reference only, never an input shortcut or exact pixel target.',
  'Approved view: render_scene {"baseRevision":<current>,"cameraId":"garden-view","clipId":"<clipId>","frame":<N>,"width":512,"height":512} for frames 0,64,104,152,192. Do not combine cameraId/camera with zoom; isolateNodeIds requires cameraMode physical; render_preview composites must stay within 1024 px per side. Do not export or save_project. If a call is rejected, read the reported field/path and correct it; never repeat the same invalid/stale call.',
].join(' ')

const HADAL_SHARED_DISCIPLINE = [
  'Native-only: use only public lowpoly_modler_* MCP tools. Never use filesystem, shell, python, node, unpacking, external geometry verification or export side channels; never touch another project.',
  'Hard budget per arm: 120 MCP calls and 900 s wall time. Aim well under that, issue one tool call per assistant step, and stop immediately once the requested finish revision 9 is reached (plus at most the five required review renders).',
  'Project starts at revision 1. Requested finish revision 9 requires exactly EIGHT successful committed apply_edits batches producing revisions 2,3,4,5,6,7,8,9. Do not create no-op/filler commits; rejected batches do not increment. Every apply_edits call must include {"dslVersion":1,"baseRevision":<current revision>,"commands":[...],"label":"<short meaningful label>"}. Always chain baseRevision from the last response; native stale-revision rejection is authoritative and a rejected stale call must never be replayed unchanged.',
  'Native batching and scoped receipts: put all commands for one goal in one apply_edits batch (one revision/undo step). Inspect once with scoped queries using {"query":{...}} arguments (summary, clips, groups, scoped keys/parts, scoped surface-analysis, bounded motion-analysis); do not page every part, face, sheet or camera. Fetch get_modeling_reference {"topic":"command","name":"<command>"} only for commands you will actually use; never browse index pages. Prefer apply_edits atomic validation; do not call preflight unless an error demands it.',
  'Safeguard protected geometry: preserve cave composition, rail mounts, hatch details, loop closure, all 22 normal maps and existing node/texture ids. Edit only the vessel assembly, its surface materials/paint and its animation keys; never edit, delete, transform or repaint cave/grotto/reef/shoal/vault/medusa/garden/outpost/hatch/rail-mount nodes or normal-mapped/protected faces. Keep Titanium a visual reference only, never an input shortcut or exact pixel target.',
  'Render discipline: approved view is saved camera garden-view at 512x512 for frames 0,64,104,152,192 using render_scene {"baseRevision":<current>,"cameraId":"garden-view","clipId":"<clipId>","frame":<N>,"width":512,"height":512}. Do not combine cameraId with zoom; isolateNodeIds requires cameraMode physical; render_preview composites must stay within 1024 px per side. Do not export or save_project.',
  'Motion-analysis receipt: use frameRange as an object {"start":0,"end":192,"step":16} (never an array); vertexSampleBudget is 250000, so the bounded 13-frame sample fits and reports closure/travel without vertex-budget truncation.',
].join(' ')

function hadalGuidedPrompt(scenario) {
  return [
    scenario.refinementBrief.prompt,
    `This session uses guided single-context staged work (guidance only; tools and permissions stay from the ordinary compact profile). ${HADAL_SHARED_DISCIPLINE}`,
    [
      'Required eight-commit staged plan; call lowpoly_modler_specialist_brief at each stage start and lowpoly_modler_specialist_handoff at each boundary:',
      `1 director: specialist_brief once; no editing; ${hadalHandoffTemplate('director', 'blockout')}`,
      `2 blockout: specialist_brief; inspect_scene {"query":{"kind":"summary"}} once, {"query":{"kind":"clips"}} once, {"query":{"kind":"groups"}} once. Identify the vessel assembly (the SSBN/NEREID vessel group subtree), its existing animated clip and the protected cave/hatch/rail nodes. Do NOT inspect every part or render; make no commit. ${hadalHandoffTemplate('blockout', 'geometry')}`,
      `3 geometry (2 commits): specialist_brief. Fetch command references once for transform-group and simplify-parts. (a) revision 2: one transform-group batch scaling the vessel assembly uniformly to 0.90 on x/y/z (the 90 cm length reduction; compute/keep its pivot). (b) before the second commit call inspect_scene {"query":{"kind":"simplify-preview","groupId":<vesselGroupId>,"includeDescendants":true}} once at revision 2; revision 3: one simplify-parts batch scoped to the vessel group subtree with includeDescendants true and previewRevision equal to the preview/current revision 2, reducing redundant surfaces without deleting protected nodes. ${hadalHandoffTemplate('geometry', 'surface')}`,
      `4 surface (3 commits): specialist_brief. Fetch command references once for create-material, update-material, assign-material and recolor-faces. Inspect materials once and scoped surface-analysis for target parts. (a) revision 4: illuminate the bridge with a native emissive material (create/update material with emissive and emissiveStrength, then assign/recolor the bridge/sensor surfaces in the same batch). (b) revision 5: improve titanium/hull readability with metallic/roughness material changes or controlled recolor on the vessel hull/skin, preserving all 22 normal maps, UVs and textures. (c) revision 6: improve stern readability with scoped material/paint updates on stern cowl/rudder/screw surfaces, preserving hatch details and normal maps. ${hadalHandoffTemplate('surface', 'animation')}`,
      `5 animation (3 commits): specialist_brief. Inspect keys scoped to the vessel group and foil subtree once. (a) revision 7: set-key all existing vessel animation key frames so their scale is 0.90 (preserve each existing position and rotation; loop frames start/end must remain identical). (b) revision 8: set-key the vessel path positions on those same frames to improve garden-view composition/separation, keeping scale 0.90, rotation, loop closure and rail mounts. (c) revision 9: set-key the existing folding/sliding foil or sleeve nodes so their articulation is clearly visible across frames 0-192 with first and last loop poses equal and existing parents/ids preserved. ${hadalHandoffTemplate('animation', 'reviewer')}`,
      '6 reviewer: specialist_brief; inspect_scene {"query":{"kind":"summary"}} and {"query":{"kind":"clips"}} once; call render_scene for the five approved 512x512 garden-view frames 0,64,104,152,192 at baseRevision 9; optionally one bounded motion-analysis for rail travel/closure. Report final revision 9 and measured preservation; no more edits after revision 9.',
    ].join(' '),
  ].join('\n\n')
}

function hadalContextPrompt({ scenario, stage, baseline }) {
  const deliverable = `Deliverable brief (data only): ${scenario.refinementBrief.prompt}`
  const protectedText = scenario.protectedProperties.properties
    .map((property) => `${property.id}: ${property.label}`)
    .join('; ')
  const briefState = [
    `Host brief baseline: ${JSON.stringify(baseline)}.`,
    `Approved view: saved camera ${scenario.approvedPoses.viewId} at ${scenario.approvedPoses.width}x${scenario.approvedPoses.height}, frames ${scenario.approvedPoses.frames.join(', ')}; rail-travel evaluation frames ${scenario.approvedPoses.motionEvaluation.startFrame}-${scenario.approvedPoses.motionEvaluation.endFrame}.`,
    `Protected properties: ${protectedText}. Visual reference Titanium is reference-only, never an input shortcut or exact pixel target.`,
    HADAL_SHARED_DISCIPLINE,
  ].join(' ')
  const handoffHint = (fromRole, nextRole) =>
    `${hadalHandoffTemplate(fromRole, nextRole)} Call inspect_scene {"query":{"kind":"summary"}} immediately before the handoff and copy its projectName/generation/revision into baseline.`
  const roleInstruction = {
    director:
      `Isolated director context. Call lowpoly_modler_specialist_brief first, inspect_scene {"query":{"kind":"summary"}} once to confirm the loaded baseline revision 1 and protected counts, and submit the stage handoff. Do not author geometry or edit. Keep this context to at most 4 MCP calls. ${handoffHint('director', 'blockout')}`,
    blockout:
      `Isolated blockout context. Call lowpoly_modler_specialist_brief first. Call inspect_scene {"query":{"kind":"summary"}}, {"query":{"kind":"clips"}} and {"query":{"kind":"groups"}} once each; identify the SSBN/NEREID vessel assembly group subtree, its clip and protected cave/hatch/rail nodes. Compare against the protected cave composition using the inspected baseline (no broad part/face pages, no extra renders, NO edits/commits in this context). Submit the stage handoff at revision 1. Keep this context to at most 10 MCP calls. ${handoffHint('blockout', 'geometry')}`,
    geometry:
      `Isolated geometry context. Call lowpoly_modler_specialist_brief first; inspect summary/groups once. You own geometry/simplify commands only (no paint/animation). Fetch references once for transform-group and simplify-parts. Make exactly TWO committed apply_edits batches: (1) revision 2: transform-group the vessel assembly group uniformly to scale {x:0.9,y:0.9,z:0.9} for the 90 cm length; (2) call inspect_scene {"query":{"kind":"simplify-preview","groupId":<vesselGroupId>,"includeDescendants":true}} once at revision 2, then revision 3: simplify-parts scoped to that vessel group subtree with includeDescendants true and previewRevision equal to the preview/current revision 2 to reduce redundant surfaces. Keep protected cave/hatch/rail nodes and all normal maps untouched. Submit handoff geometry->surface at revision 3. Keep this context to at most 16 MCP calls. ${handoffHint('geometry', 'surface')}`,
    surface:
      `Isolated surface context. Call lowpoly_modler_specialist_brief first; inspect summary/materials/scoped surface-analysis once. You own paint/material commands only; never reshape/delete geometry or edit keys. Fetch references once for create-material, update-material, assign-material and recolor-faces. Make exactly THREE committed apply_edits batches: (1) revision 4: illuminate the bridge by creating/updating a native emissive material (emissive + emissiveStrength) and assigning/recoloring the bridge/sensor surfaces in the same batch; (2) revision 5: improve titanium/hull readability with metallic/roughness material updates or controlled recolor on the vessel hull/skin, preserving normal maps/UVs/textures; (3) revision 6: improve stern readability with scoped material/paint updates on stern cowl/rudder/screw surfaces, preserving hatch details and normal maps. Never touch protected cave/hatch/rail nodes or normal-mapped protected faces. Submit handoff surface->animation at revision 6. Keep this context to at most 18 MCP calls. ${handoffHint('surface', 'animation')}`,
    animation:
      `Isolated animation context. Call lowpoly_modler_specialist_brief first; inspect summary/clips once and keys scoped to vessel/foil nodes once. You own clip/key commands only (set-key/update-clip/close-loop); never reshape geometry, paint or delete protected nodes. Fetch the set-key reference once. Make exactly THREE committed apply_edits batches: (1) revision 7: set-key every existing vessel key frame with updated scale {x:0.9,y:0.9,z:0.9} preserving its position/rotation and loop frames equal; (2) revision 8: set-key vessel path positions on those frames to improve composition/separation while keeping scale 0.9, rotation and loop closure (start/end identical); (3) revision 9: set-key the existing folding/sliding foil or sleeve nodes so articulation is visible across frames 0-192 and first/last poses match. Preserve rails/hatch/loop/22 normal maps and existing ids. Submit handoff animation->reviewer at revision 9. Keep this context to at most 18 MCP calls. ${handoffHint('animation', 'reviewer')}`,
    reviewer:
      'Isolated fresh read-only reviewer context. Call lowpoly_modler_specialist_brief first. You cannot edit. Call inspect_scene {"query":{"kind":"summary"}} and {"query":{"kind":"clips"}} once, then call render_scene for the five approved 512x512 garden-view frames 0,64,104,152,192 at baseRevision 9 with cameraId garden-view and the clipId; optionally call inspect_scene with query {"kind":"motion-analysis","clipId":"<clipId>","targetIds":["<vesselGroupId>"],"frameRange":{"start":0,"end":192,"step":16}} and inspect_scene with query {"kind":"changes","sinceRevision":1}. Report measured silhouette/separation/finish/animation-readability/preservation findings and final revision 9. Do not call specialist_handoff/review or any write/export/save tool. Keep this context to at most 12 MCP calls.',
  }[stage.id]
  const reviewHint =
    stage.role === 'reviewer'
      ? 'Review only the five specified frames at 512 square with saved camera garden-view; no previewBatch, ad-hoc cameras, isolateNodeIds or preview images.'
      : `Stay within the ${stage.id} stage objective: ${stage.objective}.`
  return [deliverable, briefState, roleInstruction, reviewHint].join('\n\n')
}

function hadalTruncatedUsage(usage, logIntegrity) {
  if (logIntegrity.status !== 'truncated') return usage
  return {
    ...usage,
    status: 'unavailable',
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    totalTokens: null,
    costUsd: null,
    reason: 'log-truncated',
  }
}

function sanitizeHadalEventForSchema(call, { role, stageId, phase = 'agent', seq = call.seq }) {
  const base = {
    seq,
    tool: call.tool,
    baseRevision: call.baseRevision ?? null,
    revision: call.revision ?? null,
    requestBytes: Buffer.byteLength(stableJson(call.input ?? {}), 'utf8'),
    responseBytes: Buffer.byteLength(call.output ?? '', 'utf8'),
    elapsedMs: Number.isFinite(call.elapsedMs) ? call.elapsedMs : null,
    offsetMs: Number.isFinite(call.offsetMs) ? call.offsetMs : null,
    errorCode: call.errorCode ?? null,
    phase,
    role,
    stageId,
  }
  if (Number.isSafeInteger(call.retryOf)) base.retryOf = call.retryOf
  if (call.sideChannel) base.sideChannel = call.sideChannel
  return sanitizeEvent(base)
}

async function runHadalTurn({ adapter, params }) {
  let turn
  try {
    turn = await adapter.runTurn(params)
  } catch (error) {
    throw hadalArmError(
      'arm-run-failed',
      safeReportText(error instanceof Error ? error.message : 'turn failed', 'turn failed', 240),
      { attemptedRealCalls: 1 },
    )
  }
  const rawText =
    typeof turn.rawText === 'string' ? turn.rawText : readJsonlSafe(params.rawLogPath)
  if (typeof turn.rawText === 'string') {
    try {
      writeFileSync(params.rawLogPath, turn.rawText, 'utf8')
    } catch {
      // Raw evidence write failure is recorded by caller if needed.
    }
  }
  if (typeof turn.stderr === 'string' && params.stderrPath) {
    try {
      writeFileSync(params.stderrPath, turn.stderr, 'utf8')
    } catch {
      // Ignore evidence stderr write failure.
    }
  }
  const startedAtMs = Number.isFinite(turn.startedAtMs) ? turn.startedAtMs : Date.now()
  const elapsedMs = Number.isFinite(turn.elapsedMs) ? turn.elapsedMs : null
  return {
    ...turn,
    rawText,
    startedAtMs,
    startedAt: turn.startedAt ?? new Date(startedAtMs).toISOString(),
    endedAt: turn.endedAt ?? isoNow(),
    elapsedMs,
  }
}

export async function openHadalDisposableCopy({
  adapter,
  copyPath,
  helperPath,
  scenario,
  appPath,
  runId = null,
}) {
  const reset = scenario.resetPolicy
  const freshExpected = reset.freshSessionRevision
  const loadedExpected = reset.editorRevisionAtStart
  const expectedBaseline = reset.expectedBaseline
  const startedAt = Date.now()
  let opened
  try {
    opened = await adapter.openProject({
      copyPath,
      helperPath,
      scenario,
      appPath,
      runId,
      expectedRevision: loadedExpected,
      freshSessionRevision: freshExpected,
      expectedBaseline,
    })
  } catch (error) {
    if (error instanceof HadalArmError || error instanceof HadalCapabilityError) throw error
    const code = typeof error?.code === 'string' ? error.code : 'reset-open-failed'
    throw hadalArmError(
      code,
      safeReportText(error instanceof Error ? error.message : 'reset open failed', 'reset open failed', 240),
      { attemptedRealCalls: 0 },
    )
  }
  const summary = opened?.summary
  if (!summary || typeof summary !== 'object') {
    throw hadalArmError('reset-open-failed', 'reset open returned no summary', {
      attemptedRealCalls: 0,
    })
  }
  const freshSummary = opened?.freshSummary ?? null
  if (!freshSummary || typeof freshSummary !== 'object' || Array.isArray(freshSummary)) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'reset open did not record the fresh isolated session summary before opening',
      { attemptedRealCalls: 0 },
    )
  }
  if (freshSummary.revision !== freshExpected) {
    throw hadalArmError(
      'reset-revision-mismatch',
      `fresh isolated session started at revision ${freshSummary.revision} instead of ${freshExpected}`,
      { attemptedRealCalls: 0 },
    )
  }
  const freshTotals = freshSummary.totals ?? {}
  const freshPartCount = freshTotals.partCount ?? 0
  const freshGroupCount = freshTotals.groupCount ?? 0
  const freshClipCount = freshTotals.clipCount ?? 0
  if (freshPartCount !== 0 || freshGroupCount !== 0 || freshClipCount !== 0) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'fresh isolated session was not blank before the disposable copy opened',
      { attemptedRealCalls: 0 },
    )
  }
  if (summary.revision !== loadedExpected) {
    throw hadalArmError(
      'reset-revision-mismatch',
      `disposable project opened at revision ${summary.revision} instead of ${loadedExpected}`,
      { attemptedRealCalls: 0 },
    )
  }
  const partCount = summary.totals?.partCount ?? 0
  const groupCount = summary.totals?.groupCount ?? 0
  const clipCount = summary.totals?.clipCount ?? 0
  if (partCount <= 0 || groupCount <= 0) {
    throw hadalArmError(
      'reset-not-archive-copy',
      'disposable reset opened an empty project instead of the pinned Hadal Garden copy; refusing blank-project reset reuse',
      { attemptedRealCalls: 0 },
    )
  }
  if (
    summary.projectName !== expectedBaseline.projectName ||
    partCount !== expectedBaseline.partCount ||
    groupCount !== expectedBaseline.groupCount ||
    clipCount !== expectedBaseline.clipCount
  ) {
    throw hadalArmError(
      'reset-scene-identity-mismatch',
      `opened scene identity (${summary.projectName ?? 'missing'}: ${partCount} parts, ${groupCount} groups, ${clipCount} clips) does not match the pinned baseline (${expectedBaseline.projectName}: ${expectedBaseline.partCount} parts, ${expectedBaseline.groupCount} groups, ${expectedBaseline.clipCount} clips)`,
      { attemptedRealCalls: 0 },
    )
  }
  const transition = opened?.transition
  if (!transition || typeof transition !== 'object' || Array.isArray(transition)) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'reset open recorded no transition evidence from fresh session to loaded baseline',
      { attemptedRealCalls: 0 },
    )
  }
  const freshGeneration = freshSummary.generation
  const loadedGeneration = summary.generation
  if (
    typeof freshGeneration !== 'string' ||
    freshGeneration.length === 0 ||
    typeof loadedGeneration !== 'string' ||
    loadedGeneration.length === 0
  ) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'fresh and loaded scene generations must be recorded for the reset transition',
      { attemptedRealCalls: 0 },
    )
  }
  if (
    transition.outcome !== 'opened' ||
    transition.freshRevision !== freshExpected ||
    transition.loadedRevision !== loadedExpected ||
    transition.terminalRevision !== loadedExpected ||
    transition.freshGeneration !== freshGeneration ||
    transition.loadedGeneration !== loadedGeneration ||
    transition.terminalGeneration !== loadedGeneration ||
    loadedGeneration === freshGeneration ||
    transition.savedRevision !== loadedExpected ||
    transition.dirty !== false ||
    typeof transition.projectReplacedReacquired !== 'boolean'
  ) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'reset open transition does not match a saved opened loaded baseline from the fresh isolated session',
      { attemptedRealCalls: 0 },
    )
  }
  if (
    transition.projectReplacedReacquired === true &&
    (transition.reacquiredRevision !== loadedExpected ||
      transition.reacquiredGeneration !== loadedGeneration)
  ) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'project-replaced summary reacquire did not observe the loaded baseline generation and revision',
      { attemptedRealCalls: 0 },
    )
  }
  const fileBasename = path.basename(copyPath)
  let copySha256 = null
  try {
    copySha256 = sha256Buffer(readFileSync(copyPath))
  } catch {
    throw hadalArmError(
      'reset-not-archive-copy',
      'disposable archive copy is missing; refusing reset without the pinned archive copy',
      { attemptedRealCalls: 0 },
    )
  }
  if (fileBasename !== scenario.source.archiveName || copySha256 !== scenario.source.sha256) {
    throw hadalArmError(
      'reset-not-archive-copy',
      'disposable archive copy basename or digest does not match the pinned Hadal Garden source',
      { attemptedRealCalls: 0 },
    )
  }
  if (
    transition.copyBasename !== fileBasename ||
    transition.copySha256 !== copySha256
  ) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'reset transition copy identity does not match the staged disposable archive copy',
      { attemptedRealCalls: 0 },
    )
  }
  if (opened.setupEvents !== undefined && !Array.isArray(opened.setupEvents)) {
    throw hadalArmError(
      'reset-transition-mismatch',
      'reset open setup events are malformed',
      { attemptedRealCalls: 0 },
    )
  }
  const elapsedMs = Number.isFinite(opened.elapsedMs)
    ? opened.elapsedMs
    : Date.now() - startedAt
  const inspectElapsedMs = Number.isFinite(opened.inspectElapsedMs)
    ? opened.inspectElapsedMs
    : null
  const rawSetupEvents = opened.setupEvents
    ? opened.setupEvents
    : [
        {
          seq: 0,
          tool: 'open_project',
          phase: 'harness-setup',
          baseRevision: freshExpected,
          revision: loadedExpected,
          requestBytes: Number.isFinite(opened.requestBytes) ? opened.requestBytes : null,
          responseBytes: Number.isFinite(opened.responseBytes) ? opened.responseBytes : null,
          elapsedMs,
          offsetMs: 0,
          errorCode: null,
        },
        {
          seq: 1,
          tool: 'inspect_scene',
          phase: 'harness-setup',
          baseRevision: summary.revision,
          revision: summary.revision,
          requestBytes: Number.isFinite(opened.inspectRequestBytes)
            ? opened.inspectRequestBytes
            : null,
          responseBytes: Number.isFinite(opened.inspectResponseBytes)
            ? opened.inspectResponseBytes
            : null,
          elapsedMs: inspectElapsedMs,
          offsetMs: elapsedMs,
          errorCode: null,
        },
      ]
  const setupEvents = rawSetupEvents.map((event) =>
    sanitizeEvent({
      ...event,
      phase: event?.phase ?? 'harness-setup',
    }),
  )
  return {
    summary,
    freshSummary,
    transition,
    copySha256,
    setupEvents,
    elapsedMs,
    inspectElapsedMs,
  }
}

async function collectHadalBaseline({ adapter, helperPath, scenario, runId, summary, renderDir }) {
  let client = null
  try {
    client = adapter.createHelperClient({
      helperPath,
      scenario,
      runId,
      purpose: 'baseline',
    })
    await client.initialize?.()
    const scene = await collectHadalSceneData(client)
    const clip = selectHadalClip(scene)
    const vesselLength = await measureHadalVesselLength(client, scene)
    const receipt = { ...buildProtectedReceipt(scene, scenario), vesselLength }
    assertHadalBaselineSubsets(receipt, scenario)
    const renders = await captureHadalApprovedFrames(client, scenario, {
      revision: scene.revision,
      clipId: clip?.clipId ?? null,
      renderDir,
    })
    if (renders.missingFrames.length > 0) {
      throw hadalArmError(
        'baseline-render-incomplete',
        `baseline render missing frames ${renders.missingFrames.join(',')}`,
        { attemptedRealCalls: 0 },
      )
    }
    return {
      receipt,
      summary: summary ?? scene.summary,
      renders: renders.frames,
    }
  } finally {
    client?.close?.()
  }
}

async function evaluateHadalArm({ adapter, helperPath, scenario, runId, baseline, renderDir }) {
  let client = null
  try {
    client = adapter.createHelperClient({
      helperPath,
      scenario,
      runId,
      purpose: 'evaluator',
    })
    return await evaluateHadalSceneWithClient({
      client,
      scenario,
      baseline: baseline.receipt,
      renderDir,
    })
  } catch (error) {
    if (error instanceof HadalArmError) throw error
    throw hadalArmError(
      'evaluator-failed',
      safeReportText(error instanceof Error ? error.message : 'evaluator failed', 'evaluator failed', 240),
      { attemptedRealCalls: 1 },
    )
  } finally {
    client?.close?.()
  }
}

export function mapHadalFinishStatus(turn) {
  if (turn.killedReason === 'timeout') return 'timeout'
  if (turn.killedReason === 'budget-exceeded') return 'budget-exceeded'
  if (turn.error || (turn.exitCode !== null && turn.exitCode !== undefined && turn.exitCode !== 0 && !turn.killedReason)) {
    return 'failed'
  }
  return 'completed'
}

async function readHadalSummary(adapter, { helperPath, scenario, runId, purpose }) {
  let client = null
  try {
    client = adapter.createHelperClient({ helperPath, scenario, runId, purpose })
    await client.initialize?.()
    const result = await client.callTool('inspect_scene', { query: { kind: 'summary' } })
    if (result.isError || !result.structuredContent) return null
    return result.structuredContent
  } catch {
    return null
  } finally {
    client?.close?.()
  }
}

function hadalSingleStages({
  armId,
  scenario,
  finalRevision,
  handoffBoundaries,
  sessionId,
  baselineRevision = scenario.resetPolicy.editorRevisionAtStart,
}) {
  const stageDefinitions = scenario.stages
  const stages = []
  const startRevision = Number.isSafeInteger(baselineRevision)
    ? baselineRevision
    : scenario.resetPolicy.editorRevisionAtStart
  let previous = startRevision
  for (let index = 0; index < stageDefinitions.length; index += 1) {
    const definition = stageDefinitions[index]
    let raw = previous
    if (index === 0) raw = previous
    else if (index === stageDefinitions.length - 1) raw = finalRevision
    else if (armId === 'B' && handoffBoundaries.has(definition.id)) {
      raw = Math.max(previous, handoffBoundaries.get(definition.id))
    } else if (armId === 'A' && index > 0) raw = previous
    if (raw > startRevision && armId === 'A' && index < stageDefinitions.length - 1) {
      raw = previous
    }
    const resultRevision = Math.max(previous, Math.min(raw, finalRevision))
    stages.push({
      stageId: definition.id,
      role: armId === 'A' ? 'compact' : definition.role,
      sessionId,
      baselineRevision: previous,
      resultRevision,
    })
    previous = resultRevision
  }
  stages[stages.length - 1].resultRevision = finalRevision
  return stages
}

async function runHadalSingleContextArm({
  armId,
  runId,
  replicate,
  scenario,
  options,
  adapter,
  helperPath,
  evidenceDir,
  scratchRoot,
  host,
  opened,
  baseline,
  baselineIdentity = null,
  runDeadline,
}) {
  const runDir = path.join(evidenceDir, 'runs', runId)
  mkdirSync(runDir, { recursive: true })
  const scratchDir = path.join(scratchRoot, 'runs', runId, 'session')
  mkdirSync(scratchDir, { recursive: true })
  const hostBrief = buildHadalHostBrief(scenario, opened.summary)
  const expected = {
    buildId: options.expectedBuildId,
    fingerprint: options.expectedFingerprint,
    binarySha256: options.expectedBinarySha256,
  }
  let helperProbe
  let guidedConfigPath = null
  try {
    if (armId === 'B') {
      guidedConfigPath = path.join(scratchDir, 'guided-specialist-config.json')
      writeJson(guidedConfigPath, { version: 1, brief: hostBrief })
      helperProbe = await adapter.probeHelper(
        helperPath,
        ['--profile', HELPER_PROFILE, '--specialist-config', guidedConfigPath],
        expected,
      )
    } else {
      helperProbe = await adapter.probeHelper(
        helperPath,
        ['--profile', HELPER_PROFILE],
        expected,
      )
      if (
        helperProbe.toolCount !== EXPECTED_HELPER.toolCount ||
        helperProbe.toolsListWireBytes !== EXPECTED_HELPER.toolsListWireBytes
      ) {
        throw hadalArmError('compact-catalog-drift', 'ordinary compact catalog drift', {
          attemptedRealCalls: 0,
        })
      }
    }
  } catch (error) {
    if (error instanceof HadalArmError) throw error
    throw hadalArmError('helper-probe-failed', safeReportText(error?.message, 'helper probe failed', 240), {
      attemptedRealCalls: 0,
    })
  }
  const armAgent = `hadal-${armId === 'A' ? 'ordinary' : 'guided'}-${runId.replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 80)
  const opencodeConfigPath = path.join(scratchDir, 'opencode.json')
  writeJson(
    opencodeConfigPath,
    opencodeAgentConfig({
      helperPath,
      configPath: guidedConfigPath,
      agentName: armAgent,
      system: HADAL_AGENT_SYSTEM,
    }),
  )
  const prompt = armId === 'A' ? scenario.refinementBrief.prompt : hadalGuidedPrompt(scenario)
  const promptSha256 = sha256Hex(prompt)
  const rawLogPath = path.join(runDir, 'turn-1.jsonl')
  const stderrPath = path.join(runDir, 'turn-1.stderr.log')
  const turn = await runHadalTurn({
    adapter,
    params: {
      armId,
      contextKind: 'single',
      role: armId === 'A' ? 'compact' : 'director',
      cwd: scratchDir,
      agent: armAgent,
      prompt,
      title: `Specialist Hadal ${armId} ${runId}`,
      rawLogPath,
      stderrPath,
      deadlineMs: runDeadline,
      maxCalls: scenario.budget.maxCalls ?? 120,
      priorCallCount: 0,
      env: {
        ...(adapter.helperEnv?.() ?? {}),
        ...isolatedOpencodeEnv({ scratchDir, configPath: opencodeConfigPath }),
      },
    },
  })
  const parsedLog = parseOpencodeLinesDetailed(turn.rawText)
  const logIntegrity = {
    status: parsedLog.complete ? 'complete' : 'truncated',
    lineCount: parsedLog.lineCount,
    malformedLines: parsedLog.malformedLines,
  }
  const events = parsedLog.events
  const extracted = extractToolCalls(events, { contextStartMs: turn.startedAtMs })
  const rawUsage = usageFromEvents(events, turn.elapsedMs)
  const usage = hadalTruncatedUsage(rawUsage, logIntegrity)
  const finishStatus = mapHadalFinishStatus(turn)
  if (finishStatus === 'failed' && extracted.calls.length === 0) {
    throw hadalArmError('arm-run-failed', 'agent turn failed without recordable calls', {
      attemptedRealCalls: 1,
    })
  }
  if (extracted.calls.length === 0 && extracted.sideChannelCalls.length === 0) {
    throw hadalArmError(
      'no-recordable-agent-events',
      'agent produced no recordable public MCP calls or side-channel events',
      { attemptedRealCalls: 1 },
    )
  }
  let sessionId = extracted.sessionId
  if (!sessionId || !STABLE_ID.test(sessionId)) sessionId = `${runId}-session`
  const handoffBoundaries = new Map()
  const stageCalls = []
  let currentStage = armId === 'A' ? 'director' : 'director'
  for (const call of extracted.calls) {
    if (armId === 'A') {
      stageCalls.push({ call, role: 'compact', stageId: currentStage })
      continue
    }
    stageCalls.push({ call, role: currentStage, stageId: currentStage })
    if (
      call.tool === 'specialist_handoff' &&
      call.status !== 'error' &&
      call.parsedOutput?.accepted === true
    ) {
      const from = call.parsedOutput.fromRole ?? call.input?.fromRole
      const next = call.parsedOutput.nextRole ?? call.input?.nextRole
      const boundaryRev = Number.isSafeInteger(call.input?.baseline?.revision)
        ? call.input.baseline.revision
        : Number.isSafeInteger(call.parsedOutput?.baseline?.revision)
          ? call.parsedOutput.baseline.revision
          : null
      if (typeof from === 'string' && boundaryRev !== null) handoffBoundaries.set(from, boundaryRev)
      if (typeof next === 'string' && scenario.stages.some((stage) => stage.id === next)) {
        currentStage = next
      }
    }
  }
  const sideEvents = extracted.sideChannelCalls.map((call) => ({
    call,
    role: armId === 'A' ? 'compact' : 'director',
    stageId: 'director',
  }))
  const orderedEvents = [...stageCalls, ...sideEvents]
    .sort((left, right) => (left.call.startMs ?? 0) - (right.call.startMs ?? 0))
    .map((entry, index) =>
      sanitizeHadalEventForSchema(entry.call, {
        role: entry.role,
        stageId: entry.stageId,
        phase: 'agent',
        seq: index,
      }),
    )
  const renderDir = path.join(runDir, 'renders')
  const evaluator = await evaluateHadalArm({
    adapter,
    helperPath,
    scenario,
    runId,
    baseline,
    renderDir,
  })
  const stages = hadalSingleStages({
    armId,
    scenario,
    finalRevision: evaluator.revision,
    handoffBoundaries,
    sessionId,
    baselineRevision: opened.summary.revision,
  })
  const capabilities = compactCapabilities(null, helperProbe)
  const session = {
    sessionId,
    role: armId === 'A' ? 'compact' : 'director',
    contextKind: 'single',
    independent: false,
    capabilities,
    usage: buildSessionUsage(usage),
    events: orderedEvents,
  }
  const armInput = {
    armId,
    label: armId === 'A' ? 'ordinary-compact' : 'staged-single-context',
    contextMode: 'single-context',
    stageSpecific: armId === 'B',
    independentReview: false,
    model: MODEL,
    helper: helperEvidence(helperProbe),
    host,
    capabilities: compactCapabilities(null, helperProbe),
    budget: { ...scenario.budget },
    harnessSetup: opened.setupEvents,
    ...(baselineIdentity
      ? { baselineIdentity: { digest: baselineIdentity.digest, ...baselineIdentity.identity } }
      : {}),
    sessions: [session],
    stages,
    finish: { revision: evaluator.revision, status: finishStatus },
    renders: evaluator.renders,
    railTravel: evaluator.railTravel,
    goalVerification: evaluator.goalVerification,
    protectedAudit: evaluator.protectedAudit,
  }
  const runLive = {
    runId,
    armId,
    replicate,
    status: finishStatus,
    completion: {
      completed: finishStatus === 'completed',
      finalRevision: evaluator.revision,
      requestedRevision: scenario.requestedFinishRevision,
      revisionMatched: evaluator.revision === scenario.requestedFinishRevision,
      logIntegrity,
    },
    promptSha256,
    contextKind: 'single',
    calls: extracted.calls.length,
    sideChannelEvents: extracted.sideChannelCalls.length,
    harnessSetup: opened.setupEvents,
    logIntegrity,
    missingFrames: evaluator.missingFrames,
    renderErrors: evaluator.renderErrors,
    tokens: {
      status: usage.status,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      totalTokens: usage.totalTokens,
      reason: usage.reason,
    },
    costUsd: usage.costUsd,
    latency: {
      wallMs: turn.elapsedMs,
      contextCount: 1,
      toolTimeoutMs: TOOL_TIMEOUT_MS,
    },
    evaluator,
  }
  const rawRun = {
    runId,
    armId,
    replicate,
    armInput,
    runLive,
    evaluator,
    baseline: baseline.receipt,
    baselineRenders: baseline.renders ?? [],
    baselineIdentity: baselineIdentity
      ? { digest: baselineIdentity.digest, ...baselineIdentity.identity }
      : null,
    opened: opened.summary,
    transition: opened.transition ?? null,
    helperProbe,
    promptSha256,
    logIntegrity,
    turn: {
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      elapsedMs: turn.elapsedMs,
      exitCode: turn.exitCode ?? null,
      signal: turn.signal ?? null,
      killedReason: turn.killedReason ?? null,
      error: turn.error ?? null,
    },
  }
  writeJson(path.join(runDir, 'run.json'), rawRun)
  return rawRun
}

export const HADAL_CONTEXT_CALL_QUOTAS = {
  director: 5,
  blockout: 13,
  geometry: 22,
  surface: 24,
  animation: 22,
  reviewer: 34,
}

async function runHadalIsolatedArm({
  runId,
  replicate,
  scenario,
  options,
  adapter,
  helperPath,
  evidenceDir,
  scratchRoot,
  host,
  opened,
  baseline,
  baselineIdentity = null,
  runDeadline,
}) {
  const armId = 'C'
  const runDir = path.join(evidenceDir, 'runs', runId)
  mkdirSync(runDir, { recursive: true })
  const hostBrief = buildHadalHostBrief(scenario, opened.summary)
  const expected = {
    buildId: options.expectedBuildId,
    fingerprint: options.expectedFingerprint,
    binarySha256: options.expectedBinarySha256,
  }
  const delegationRunId = `run-${runId.replace(/[^A-Za-z0-9._-]/g, '-')}`
  const contexts = []
  const sessions = []
  const contextOrder = scenario.stages.map((stage) => ({
    contextKind: stage.id,
    role: stage.role,
    stageId: stage.id,
  }))
  let cumulativeCalls = 0
  let directorSessionId = null
  let currentRevision = opened.summary.revision ?? scenario.resetPolicy.editorRevisionAtStart
  let finishStatus = 'completed'
  const revisionsByIndex = []
  const prompts = []
  for (let index = 0; index < contextOrder.length; index += 1) {
    const spec = contextOrder[index]
    const contextId = `${runId}-ctx-${String(index + 1).padStart(2, '0')}-${spec.role}`
    const scratchDir = path.join(scratchRoot, 'runs', runId, 'contexts', contextId)
    mkdirSync(scratchDir, { recursive: true })
    const roleAgent = `role-${spec.role}-${contextId.replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 80)
    const specialistId = `specialist-${spec.role}-${index + 1}`
    const roleConfigPath = path.join(scratchDir, 'specialist-config.json')
    writeJson(roleConfigPath, {
      version: 1,
      role: spec.role,
      delegation: { runId: delegationRunId, specialistId },
      brief: hostBrief,
    })
    const opencodeConfigPath = path.join(scratchDir, 'opencode.json')
    writeJson(
      opencodeConfigPath,
      opencodeAgentConfig({
        helperPath,
        configPath: roleConfigPath,
        agentName: roleAgent,
        system: HADAL_AGENT_SYSTEM,
      }),
    )
    let probe
    try {
      probe = await adapter.probeHelper(
        helperPath,
        ['--profile', HELPER_PROFILE, '--specialist-config', roleConfigPath],
        expected,
      )
    } catch (error) {
      throw hadalArmError(
        'role-capability-failed',
        safeReportText(error?.message, 'role helper probe failed', 240),
        { attemptedRealCalls: index > 0 ? 1 : 0 },
      )
    }
    if (probe.toolNames?.some((name) => !KNOWN_TOOL_SET.has(name))) {
      throw hadalArmError('role-catalog-drift', 'role context catalog includes unexpected tool', {
        attemptedRealCalls: index > 0 ? 1 : 0,
      })
    }
    if (
      spec.role === 'reviewer' &&
      probe.toolNames?.some((name) => probe.readOnlyByTool?.[name] !== true)
    ) {
      throw hadalArmError('reviewer-not-read-only', 'reviewer catalog includes non-read-only tool', {
        attemptedRealCalls: index > 0 ? 1 : 0,
      })
    }
    const baselineState = {
      projectName: opened.summary.projectName ?? null,
      generation: opened.summary.generation ?? null,
      revision: currentRevision,
    }
    const stage = scenario.stages.find((entry) => entry.id === spec.stageId)
    const prompt = hadalContextPrompt({ scenario, stage, baseline: baselineState })
    prompts.push(sha256Hex(prompt))
    const promptSha256 = sha256Hex(prompt)
    const globalMaxCalls = scenario.budget.maxCalls ?? 120
    const contextQuota = HADAL_CONTEXT_CALL_QUOTAS[spec.role] ?? 15
    const contextCallLimit = Math.min(globalMaxCalls, cumulativeCalls + contextQuota)
    const rawLogPath = path.join(runDir, `context-${String(index + 1).padStart(2, '0')}.jsonl`)
    const stderrPath = path.join(runDir, `context-${String(index + 1).padStart(2, '0')}.stderr.log`)
    const turn = await runHadalTurn({
      adapter,
      params: {
        armId,
        contextKind: spec.contextKind,
        role: spec.role,
        contextIndex: index + 1,
        cwd: scratchDir,
        agent: roleAgent,
        prompt,
        title: `Specialist Hadal C ${runId} ${spec.contextKind}`,
        rawLogPath,
        stderrPath,
        deadlineMs: runDeadline,
        maxCalls: contextCallLimit,
        priorCallCount: cumulativeCalls,
        env: {
          ...(adapter.helperEnv?.() ?? {}),
          ...isolatedOpencodeEnv({ scratchDir, configPath: opencodeConfigPath }),
        },
      },
    })
    const parsedLog = parseOpencodeLinesDetailed(turn.rawText)
    const logIntegrity = {
      status: parsedLog.complete ? 'complete' : 'truncated',
      lineCount: parsedLog.lineCount,
      malformedLines: parsedLog.malformedLines,
    }
    const extracted = extractToolCalls(parsedLog.events, { contextStartMs: turn.startedAtMs })
    cumulativeCalls += extracted.calls.length
    const globalBudgetExhausted = cumulativeCalls >= globalMaxCalls
    const contextStatus = mapHadalFinishStatus(turn)
    const contextBudgetTruncated =
      contextStatus === 'budget-exceeded' && !globalBudgetExhausted
    if (contextStatus === 'failed' || extracted.calls.length === 0) {
      if (extracted.calls.length === 0 && logIntegrity.status === 'complete') {
        throw hadalArmError(
          'no-recordable-agent-events',
          `isolated ${spec.role} context produced no recordable public MCP calls`,
          { attemptedRealCalls: 1 },
        )
      }
      if (contextStatus === 'failed') {
        throw hadalArmError(
          'arm-run-failed',
          `isolated ${spec.role} context failed`,
          { attemptedRealCalls: 1 },
        )
      }
    }
    if (contextStatus === 'timeout') finishStatus = 'timeout'
    if (contextStatus === 'budget-exceeded' && globalBudgetExhausted) {
      finishStatus = 'budget-exceeded'
    }
    let sessionId = extracted.sessionId
    if (!sessionId || !STABLE_ID.test(sessionId)) {
      sessionId = `${runId}-context-${index + 1}-session`
    }
    if (index === 0) directorSessionId = sessionId
    const parentSessionId = index === 0 ? null : directorSessionId
    const usage = hadalTruncatedUsage(usageFromEvents(parsedLog.events, turn.elapsedMs), logIntegrity)
    const capabilities = compactCapabilities(spec.role, probe)
    const eventEntries = [
      ...extracted.calls.map((call) => ({ call, role: spec.role, stageId: spec.stageId })),
      ...extracted.sideChannelCalls.map((call) => ({
        call,
        role: spec.role,
        stageId: spec.stageId,
      })),
    ]
      .sort((left, right) => (left.call.startMs ?? 0) - (right.call.startMs ?? 0))
      .map((entry, eventIndex) =>
        sanitizeHadalEventForSchema(entry.call, {
          role: spec.role,
          stageId: spec.stageId,
          phase: 'agent',
          seq: eventIndex,
        }),
      )
    const session = {
      sessionId,
      role: spec.role,
      contextKind: 'fresh',
      independent: spec.role === 'reviewer',
      ...(parentSessionId ? { parentSessionId } : {}),
      helper: helperEvidence(probe, spec.role),
      capabilities,
      usage: buildSessionUsage(usage),
      events: eventEntries,
    }
    sessions.push(session)
    contexts.push({
      contextId,
      role: spec.role,
      stageId: spec.stageId,
      opencodeSessionId: sessionId,
      parentSessionId,
      contextKind: 'fresh',
      independent: spec.role === 'reviewer',
      readOnly: spec.role === 'reviewer',
      roleConfigured: true,
      catalogRole: spec.role,
      roleFiltered: true,
      helper: helperEvidence(probe, spec.role),
      toolsListWireBytes: probe.toolsListWireBytes ?? null,
      toolCount: probe.toolCount ?? null,
      promptSha256,
      status: contextStatus,
      callLimit: contextCallLimit,
      cumulativeCallsAfter: cumulativeCalls,
      contextBudgetTruncated,
      baselineRevision: baselineState.revision,
      resultRevision: currentRevision,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      elapsedMs: turn.elapsedMs,
      toolCalls: extracted.calls.length,
      sideChannelEvents: extracted.sideChannelCalls.length,
      failures: extracted.calls.filter((call) => call.status === 'error').length,
      retries: extracted.calls.filter((call) => Number.isSafeInteger(call.retryOf)).length,
      usage,
      logIntegrity,
      prompt,
    })
    const after = await readHadalSummary(adapter, {
      helperPath,
      scenario,
      runId,
      purpose: `summary-${index + 1}`,
    })
    if (after && Number.isSafeInteger(after.revision)) currentRevision = after.revision
    contexts[contexts.length - 1].resultRevision = currentRevision
    revisionsByIndex.push(currentRevision)
  }
  const renderDir = path.join(runDir, 'renders')
  const evaluator = await evaluateHadalArm({
    adapter,
    helperPath,
    scenario,
    runId,
    baseline,
    renderDir,
  })
  const finalRevision = evaluator.revision
  const stageSessionIds = sessions.map((session) => session.sessionId)
  const stages = []
  let previous = opened.summary.revision ?? scenario.resetPolicy.editorRevisionAtStart
  for (let index = 0; index < scenario.stages.length; index += 1) {
    const definition = scenario.stages[index]
    const raw =
      index === scenario.stages.length - 1
        ? finalRevision
        : revisionsByIndex[index] ?? previous
    const resultRevision = Math.max(previous, Math.min(raw, finalRevision))
    stages.push({
      stageId: definition.id,
      role: definition.role,
      sessionId: stageSessionIds[index],
      baselineRevision: previous,
      resultRevision,
    })
    previous = resultRevision
  }
  stages[stages.length - 1].resultRevision = finalRevision
  const primaryProbe = contexts[0]?.helper
    ? {
        ...contexts[0].helper,
        profile: 'release',
        catalogProfile: 'compact',
      }
    : {}
  const primaryHelperProbe = {
    serverName: primaryProbe.serverName ?? 'lowpoly-modler',
    serverVersion: primaryProbe.serverVersion ?? '0.1.0',
    protocolVersion: primaryProbe.protocolVersion ?? PROTOCOL_VERSION,
    profile: 'release',
    catalogProfile: 'compact',
    buildId: primaryProbe.buildId ?? options.expectedBuildId,
    catalogFingerprint: primaryProbe.catalogFingerprint ?? options.expectedFingerprint,
    schemaFingerprint: primaryProbe.schemaFingerprint ?? null,
    binarySha256: primaryProbe.binarySha256 ?? options.expectedBinarySha256,
    identityStatus: 'match',
    verified: true,
    verifiedWith: 'specialist-benchmark-live-probe',
    toolsListWireBytes: primaryProbe.toolsListWireBytes ?? null,
    toolCount: primaryProbe.toolCount ?? null,
  }
  const armInput = {
    armId: 'C',
    label: 'staged-isolated-specialists',
    contextMode: 'fresh-contexts',
    stageSpecific: true,
    independentReview: true,
    model: MODEL,
    helper: helperEvidence(primaryHelperProbe, 'director'),
    host,
    capabilities: compactCapabilities(null, primaryHelperProbe),
    budget: { ...scenario.budget },
    harnessSetup: opened.setupEvents,
    ...(baselineIdentity
      ? { baselineIdentity: { digest: baselineIdentity.digest, ...baselineIdentity.identity } }
      : {}),
    sessions,
    stages,
    finish: { revision: finalRevision, status: finishStatus },
    renders: evaluator.renders,
    railTravel: evaluator.railTravel,
    goalVerification: evaluator.goalVerification,
    protectedAudit: evaluator.protectedAudit,
  }
  const runLive = {
    runId,
    armId: 'C',
    replicate,
    status: finishStatus,
    completion: {
      completed: finishStatus === 'completed',
      finalRevision,
      requestedRevision: scenario.requestedFinishRevision,
      revisionMatched: finalRevision === scenario.requestedFinishRevision,
      contextCountExecuted: sessions.length,
      plannedContextCount: contextOrder.length,
    },
    contextPromptSha256: prompts,
    contexts: contexts.map((context) => ({
      ...context,
      prompt: undefined,
    })),
    calls: sessions.reduce((sum, session) => sum + session.events.length, 0),
    sideChannelEvents: contexts.reduce((sum, context) => sum + context.sideChannelEvents, 0),
    harnessSetup: opened.setupEvents,
    latency: {
      wallMs: contexts.reduce((sum, context) => sum + (context.elapsedMs ?? 0), 0),
      contextCount: contexts.length,
      perContextMs: contexts.map((context) => context.elapsedMs),
      toolTimeoutMs: TOOL_TIMEOUT_MS,
    },
    evaluator,
    sequentialWriter: true,
  }
  const rawRun = {
    runId,
    armId: 'C',
    replicate,
    armInput,
    runLive,
    evaluator,
    baseline: baseline.receipt,
    baselineRenders: baseline.renders ?? [],
    baselineIdentity: baselineIdentity
      ? { digest: baselineIdentity.digest, ...baselineIdentity.identity }
      : null,
    opened: opened.summary,
    transition: opened.transition ?? null,
    contexts,
    sessions,
    logIntegrity: contexts.map((context) => context.logIntegrity),
  }
  writeJson(path.join(runDir, 'run.json'), rawRun)
  return rawRun
}

const HADAL_BLIND_BACKGROUND = [245, 245, 245]

function hadalBackgroundPixel(r, g, b) {
  return (
    Math.abs(r - HADAL_BLIND_BACKGROUND[0]) <= 18 &&
    Math.abs(g - HADAL_BLIND_BACKGROUND[1]) <= 18 &&
    Math.abs(b - HADAL_BLIND_BACKGROUND[2]) <= 18
  )
}

function hadalImageStats(buffer) {
  const image = decode(new Uint8Array(buffer))
  const channels = image.channels ?? image.data.length / (image.width * image.height)
  const width = image.width
  const height = image.height
  if (width <= 0 || height <= 0) return null
  if (channels !== 3 && channels !== 4) return null
  const step = 2
  let sampled = 0
  let nonBackground = 0
  let edgeTouching = 0
  let brightPixels = 0
  let cyanPixels = 0
  let luminanceSum = 0
  let minX = width
  let minY = height
  let maxX = -1
  let maxY = -1
  const colors = new Set()
  const wideColors = new Set()
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const offset = (y * width + x) * channels
      const r = image.data[offset]
      const g = image.data[offset + 1]
      const b = image.data[offset + 2]
      const alpha = channels === 4 ? image.data[offset + 3] : 255
      sampled += 1
      if (alpha < 8) continue
      if (hadalBackgroundPixel(r, g, b)) continue
      nonBackground += 1
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
      luminanceSum += luminance
      if (luminance >= 150) brightPixels += 1
      if (b >= 120 && g >= 100 && b > r + 20 && g > r + 10) cyanPixels += 1
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      colors.add(`${r >> 5}:${g >> 5}:${b >> 5}`)
      wideColors.add(`${r >> 3}:${g >> 3}:${b >> 3}`)
      if (x === 0 || y === 0 || x >= width - 2 || y >= height - 2) edgeTouching += 1
    }
  }
  const cols = Math.ceil(width / step)
  const rows = Math.ceil(height / step)
  const gridNonBg = new Uint8Array(cols * rows)
  const gridLum = new Float64Array(cols * rows)
  for (let gy = 0, y = 0; y < height; y += step, gy += 1) {
    let gx = 0
    for (let x = 0; x < width; x += step, gx += 1) {
      const offset = (y * width + x) * channels
      const r = image.data[offset]
      const g = image.data[offset + 1]
      const b = image.data[offset + 2]
      const alpha = channels === 4 ? image.data[offset + 3] : 255
      const index = gy * cols + gx
      const nonBg = alpha >= 8 && !hadalBackgroundPixel(r, g, b)
      gridNonBg[index] = nonBg ? 1 : 0
      gridLum[index] = 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
  }
  let edgeContrastSum = 0
  let edgeContrastCount = 0
  for (let gy = 0; gy < rows; gy += 1) {
    for (let gx = 0; gx < cols; gx += 1) {
      const index = gy * cols + gx
      if (!gridNonBg[index]) continue
      for (const [nx, ny] of [
        [gx - 1, gy],
        [gx + 1, gy],
        [gx, gy - 1],
        [gx, gy + 1],
      ]) {
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue
        const neighbor = ny * cols + nx
        if (gridNonBg[neighbor]) continue
        edgeContrastSum += Math.abs(gridLum[index] - gridLum[neighbor])
        edgeContrastCount += 1
      }
    }
  }
  return {
    width,
    height,
    sampledPixels: sampled,
    nonBackgroundPixels: nonBackground,
    coverageFraction: sampled > 0 ? Number((nonBackground / sampled).toFixed(6)) : 0,
    edgeTouchingPixels: edgeTouching,
    quantizedColorCount: colors.size,
    wideColorCount: wideColors.size,
    brightPixels,
    cyanPixels,
    meanLuminance: nonBackground > 0 ? Number((luminanceSum / nonBackground).toFixed(3)) : 0,
    edgeContrast:
      edgeContrastCount > 0
        ? Number((edgeContrastSum / edgeContrastCount).toFixed(3))
        : 0,
    subjectBounds:
      nonBackground > 0
        ? {
            minX,
            minY,
            maxX,
            maxY,
            normalizedWidth: Number(((maxX - minX + step) / width).toFixed(4)),
            normalizedHeight: Number(((maxY - minY + step) / height).toFixed(4)),
          }
        : null,
    sha256: sha256Buffer(buffer),
  }
}

function hadalImageChangedFraction(bufferA, bufferB) {
  if (!bufferA || !bufferB) return null
  let imageA
  let imageB
  try {
    imageA = decode(new Uint8Array(bufferA))
    imageB = decode(new Uint8Array(bufferB))
  } catch {
    return null
  }
  if (imageA.width !== imageB.width || imageA.height !== imageB.height) return null
  const channelsA = imageA.channels ?? imageA.data.length / (imageA.width * imageA.height)
  const channelsB = imageB.channels ?? imageB.data.length / (imageB.width * imageB.height)
  if (channelsA < 3 || channelsB < 3) return null
  const step = 2
  let changed = 0
  let sampled = 0
  for (let y = 0; y < imageA.height; y += step) {
    for (let x = 0; x < imageA.width; x += step) {
      const a = (y * imageA.width + x) * channelsA
      const b = (y * imageB.width + x) * channelsB
      sampled += 1
      if (
        Math.abs(imageA.data[a] - imageB.data[b]) +
          Math.abs(imageA.data[a + 1] - imageB.data[b + 1]) +
          Math.abs(imageA.data[a + 2] - imageB.data[b + 2]) >
        24
      ) {
        changed += 1
      }
    }
  }
  return sampled > 0 ? Number((changed / sampled).toFixed(6)) : 0
}

function hadalMeanStat(statsList, key) {
  if (!Array.isArray(statsList) || statsList.length === 0) return null
  let sum = 0
  let count = 0
  for (const stats of statsList) {
    if (stats && Number.isFinite(stats[key])) {
      sum += stats[key]
      count += 1
    }
  }
  return count > 0 ? Number((sum / count).toFixed(6)) : null
}

const HADAL_OBSERVED_FIELDS = [
  ['measuredFrames', 'count'],
  ['requiredFrames', 'count'],
  ['distinctFrameHashes', 'count'],
  ['maxQuantizedColors', 'count'],
  ['baselineReferenceAvailable', 'boolean'],
  ['meanChangedFromBaseline', 'number'],
  ['meanEdgeContrast', 'number'],
  ['baselineEdgeContrast', 'number'],
  ['meanLuminance', 'number'],
  ['baselineLuminance', 'number'],
  ['meanBrightPixels', 'number'],
  ['baselineBrightPixels', 'number'],
  ['meanCyanPixels', 'number'],
  ['baselineCyanPixels', 'number'],
  ['meanWideColors', 'number'],
  ['baselineWideColors', 'number'],
  ['maxNonLoopFrameDelta', 'number'],
  ['loopFrameDelta', 'number'],
  ['loopClosed', 'boolean'],
  ['visibleRefinement', 'boolean'],
  ['meaningfulRefinement', 'boolean'],
]

function sanitizeHadalObservedMetrics(observed) {
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return null
  const clean = {}
  for (const [field, kind] of HADAL_OBSERVED_FIELDS) {
    const value = observed[field]
    if (kind === 'count') {
      clean[field] = Number.isSafeInteger(value) && value >= 0 ? value : 0
    } else if (kind === 'boolean') {
      clean[field] = typeof value === 'boolean' ? value : false
    } else {
      clean[field] =
        typeof value === 'number' && Number.isFinite(value) ? value : null
    }
  }
  return clean
}

function hadalBlindVerdicts({ frameStats, baselineStats, pairDeltas, rubric }) {
  const frames = rubric.requiredFrames
  const measured = frames.filter((frame) => frameStats[frame] !== null)
  const allPresent = measured.length === frames.length
  const nonEmpty =
    measured.length > 0 &&
    measured.every((frame) => frameStats[frame].nonBackgroundPixels > 0)
  const framed =
    nonEmpty &&
    measured.every(
      (frame) =>
        frameStats[frame].coverageFraction >= 0.005 &&
        frameStats[frame].coverageFraction <= 0.95 &&
        frameStats[frame].edgeTouchingPixels === 0,
    )
  const measuredStats = measured.map((frame) => frameStats[frame])
  const baselinePresent =
    Boolean(baselineStats) &&
    frames.every((frame) => baselineStats[frame] !== null && baselineStats[frame] !== undefined)
  const baselineList = baselinePresent
    ? frames.map((frame) => baselineStats[frame])
    : []
  const maxColors = measuredStats.reduce(
    (max, stats) => Math.max(max, stats.quantizedColorCount ?? 0),
    0,
  )
  const distinctHashes = new Set(measuredStats.map((stats) => stats.sha256)).size
  const changedValues = measured
    .map((frame) => frameStats[frame].changedFromBaseline)
    .filter((value) => Number.isFinite(value))
  const meanChanged =
    changedValues.length > 0
      ? Number(
          (
            changedValues.reduce((sum, value) => sum + value, 0) /
            changedValues.length
          ).toFixed(6),
        )
      : null
  const meanEdgeContrast = hadalMeanStat(measuredStats, 'edgeContrast')
  const baselineEdgeContrast = hadalMeanStat(baselineList, 'edgeContrast')
  const meanLuminance = hadalMeanStat(measuredStats, 'meanLuminance')
  const baselineLuminance = hadalMeanStat(baselineList, 'meanLuminance')
  const meanBright = hadalMeanStat(measuredStats, 'brightPixels')
  const baselineBright = hadalMeanStat(baselineList, 'brightPixels')
  const meanCyan = hadalMeanStat(measuredStats, 'cyanPixels')
  const baselineCyan = hadalMeanStat(baselineList, 'cyanPixels')
  const meanWideColors = hadalMeanStat(measuredStats, 'wideColorCount')
  const baselineWideColors = hadalMeanStat(baselineList, 'wideColorCount')
  const maxPairDelta = pairDeltas?.maxNonLoopDelta ?? null
  const loopDelta = pairDeltas?.loopDelta ?? null
  const loopClosed = loopDelta !== null ? loopDelta <= 0.002 : true
  const visibleRefinement =
    baselinePresent && meanChanged !== null && meanChanged >= 0.0008
  const meaningfulRefinement =
    baselinePresent && meanChanged !== null && meanChanged >= 0.008
  const contrastPreserved =
    baselinePresent &&
    meanEdgeContrast !== null &&
    baselineEdgeContrast !== null &&
    (baselineEdgeContrast <= 0
      ? meanEdgeContrast >= 1
      : meanEdgeContrast >= baselineEdgeContrast * 0.95)
  const contrastPartial =
    baselinePresent &&
    meanEdgeContrast !== null &&
    baselineEdgeContrast !== null &&
    (baselineEdgeContrast <= 0
      ? meanEdgeContrast > 0
      : meanEdgeContrast >= baselineEdgeContrast * 0.8)
  const finishSignal =
    baselinePresent &&
    ((baselineBright ?? 0) <= 0
      ? (meanBright ?? 0) > 0
      : (meanBright ?? 0) > baselineBright * 1.01) ||
    (baselinePresent &&
      ((baselineCyan ?? 0) <= 0
        ? (meanCyan ?? 0) > 0
        : (meanCyan ?? 0) > baselineCyan * 1.02)) ||
    (baselinePresent &&
      ((baselineLuminance ?? 0) <= 0
        ? (meanLuminance ?? 0) > 0
        : (meanLuminance ?? 0) > baselineLuminance * 1.003)) ||
    (baselinePresent &&
      (meanWideColors ?? 0) > (baselineWideColors ?? 0))
  const verdicts = {
    silhouette: (() => {
      if (!allPresent) return measured.length > 0 && nonEmpty ? 'partial' : 'fail'
      if (!nonEmpty || !framed) return 'fail'
      if (!baselinePresent) return 'partial'
      if (visibleRefinement && contrastPreserved) return 'pass'
      if (visibleRefinement || contrastPartial) return 'partial'
      return 'partial'
    })(),
    separation: (() => {
      if (!allPresent) return measured.length > 0 && nonEmpty ? 'partial' : 'fail'
      if (!nonEmpty || !framed) return 'fail'
      if (!baselinePresent) return 'partial'
      if (visibleRefinement && contrastPreserved) return 'pass'
      if (contrastPartial) return 'partial'
      return 'fail'
    })(),
    finish: (() => {
      if (!allPresent) return measured.length > 0 ? 'partial' : 'fail'
      if (!nonEmpty || !framed) return 'fail'
      if (!baselinePresent) return maxColors >= 8 ? 'partial' : 'fail'
      if (meaningfulRefinement && finishSignal && maxColors >= 8) return 'pass'
      if (visibleRefinement && maxColors >= 4) return 'partial'
      return 'fail'
    })(),
    animationReadability: (() => {
      if (!allPresent) return distinctHashes >= 2 ? 'partial' : 'fail'
      if (!nonEmpty) return 'fail'
      if (distinctHashes < 3 || (maxPairDelta !== null && maxPairDelta < 0.002)) {
        return 'fail'
      }
      if (!loopClosed) return 'partial'
      if (distinctHashes >= 4 && maxPairDelta !== null && maxPairDelta >= 0.01) {
        return 'pass'
      }
      return 'partial'
    })(),
    preservation: (() => {
      if (!allPresent) return measured.length > 0 ? 'partial' : 'fail'
      if (!nonEmpty || !framed) return 'fail'
      if (!baselinePresent) return 'partial'
      if (!loopClosed) return 'fail'
      if (visibleRefinement && meanChanged <= 0.35 && contrastPreserved) return 'pass'
      if (contrastPartial && meanChanged <= 0.5) return 'partial'
      return 'partial'
    })(),
  }
  for (const criterion of rubric.criteria) {
    if (!(criterion.id in verdicts)) verdicts[criterion.id] = 'fail'
  }
  return {
    status: allPresent ? 'scored' : measured.length > 0 ? 'partial' : 'unavailable',
    verdicts,
    observed: {
      measuredFrames: measured.length,
      requiredFrames: frames.length,
      distinctFrameHashes: distinctHashes,
      maxQuantizedColors: maxColors,
      baselineReferenceAvailable: baselinePresent,
      meanChangedFromBaseline: meanChanged,
      meanEdgeContrast,
      baselineEdgeContrast,
      meanLuminance,
      baselineLuminance,
      meanBrightPixels: meanBright,
      baselineBrightPixels: baselineBright,
      meanCyanPixels: meanCyan,
      baselineCyanPixels: baselineCyan,
      meanWideColors,
      baselineWideColors,
      maxNonLoopFrameDelta: maxPairDelta,
      loopFrameDelta: loopDelta,
      loopClosed,
      visibleRefinement,
      meaningfulRefinement,
    },
  }
}

export function scoreHadalBlindDirectory({ blindDir, scenario }) {
  const rubric = scenario.blindedScoringRubric
  const frames = rubric.requiredFrames
  const viewId = rubric.requiredViews[0]
  let dirs = []
  try {
    dirs = readdirSync(blindDir, { withFileTypes: true })
  } catch {
    return { unitCount: 0, units: {} }
  }
  const referenceDir = path.join(blindDir, 'reference')
  const baselineStats = {}
  const baselineBuffers = {}
  for (const frame of frames) {
    const imagePath = path.join(referenceDir, `${viewId}-frame-${frame}.png`)
    if (!existsSync(imagePath)) {
      baselineStats[frame] = null
      continue
    }
    try {
      const buffer = readFileSync(imagePath)
      baselineBuffers[frame] = buffer
      baselineStats[frame] = hadalImageStats(buffer)
    } catch {
      baselineStats[frame] = null
    }
  }
  const units = {}
  for (const entry of dirs.filter((item) => item.isDirectory() && /^unit-[A-Za-z0-9._-]+$/.test(item.name)).sort()) {
    const frameStats = {}
    const frameBuffers = {}
    for (const frame of frames) {
      const imagePath = path.join(blindDir, entry.name, `${viewId}-frame-${frame}.png`)
      if (!existsSync(imagePath)) {
        frameStats[frame] = null
        continue
      }
      try {
        const buffer = readFileSync(imagePath)
        frameBuffers[frame] = buffer
        const stats = hadalImageStats(buffer)
        if (stats) {
          stats.changedFromBaseline = baselineBuffers[frame]
            ? hadalImageChangedFraction(buffer, baselineBuffers[frame])
            : null
        }
        frameStats[frame] = stats
      } catch {
        frameStats[frame] = null
      }
    }
    let maxNonLoopDelta = null
    for (let i = 0; i < frames.length; i += 1) {
      for (let j = i + 1; j < frames.length; j += 1) {
        if (frames[i] === 0 && frames[j] === 192) continue
        const delta = hadalImageChangedFraction(
          frameBuffers[frames[i]],
          frameBuffers[frames[j]],
        )
        if (delta !== null && (maxNonLoopDelta === null || delta > maxNonLoopDelta)) {
          maxNonLoopDelta = delta
        }
      }
    }
    const loopDelta = hadalImageChangedFraction(frameBuffers[0], frameBuffers[192])
    units[entry.name] = hadalBlindVerdicts({
      frameStats,
      baselineStats,
      pairDeltas: { maxNonLoopDelta, loopDelta },
      rubric,
    })
  }
  return { unitCount: Object.keys(units).length, units }
}

export async function runHadalBlindedScoring({
  rawRuns,
  scenario,
  evidenceRoot,
  adapter = null,
}) {
  if (adapter && typeof adapter.scoreBlinded === 'function') {
    const provided = await adapter.scoreBlinded({ rawRuns, scenario, evidenceRoot })
    return {
      mapping: provided.mapping ?? {},
      verdictsByRunId: provided.verdictsByRunId ?? {},
      observedByRunId: provided.observedByRunId ?? {},
      reconciliationByRunId: provided.reconciliationByRunId ?? {},
      blindDir: provided.blindDir ?? null,
      units: provided.units ?? {},
      adapter: adapter.name ?? 'custom',
    }
  }
  const blindDir = path.join(evidenceRoot, 'blind', randomBytes(6).toString('hex'))
  mkdirSync(blindDir, { recursive: true })
  const rubricPath = path.join(blindDir, 'blind-rubric.json')
  writeFileSync(
    rubricPath,
    `${JSON.stringify({ schemaVersion: 1, ...scenario.blindedScoringRubric }, null, 2)}\n`,
    'utf8',
  )
  const viewId = scenario.blindedScoringRubric.requiredViews[0]
  const referenceSource = [...rawRuns]
    .sort((left, right) => left.runId.localeCompare(right.runId))
    .find((run) =>
      scenario.blindedScoringRubric.requiredFrames.every((frame) =>
        existsSync(
          path.join(
            evidenceRoot,
            'runs',
            run.runId,
            'baseline-renders',
            `${viewId}-frame-${frame}.png`,
          ),
        ),
      ),
    )
  const referenceDir = path.join(blindDir, 'reference')
  if (referenceSource) {
    mkdirSync(referenceDir, { recursive: true })
    for (const frame of scenario.blindedScoringRubric.requiredFrames) {
      await copyFile(
        path.join(
          evidenceRoot,
          'runs',
          referenceSource.runId,
          'baseline-renders',
          `${viewId}-frame-${frame}.png`,
        ),
        path.join(referenceDir, `${viewId}-frame-${frame}.png`),
      )
    }
  }
  const mapping = {}
  const ordered = [...rawRuns].sort(() => 0.5 - Math.random())
  for (const run of ordered) {
    const unitId = `unit-${randomBytes(6).toString('hex')}`
    mapping[run.runId] = unitId
    const unitDir = path.join(blindDir, unitId)
    mkdirSync(unitDir, { recursive: true })
    for (const render of run.evaluator?.renders ?? []) {
      const source = path.join(
        evidenceRoot,
        'runs',
        run.runId,
        'renders',
        `${render.viewId}-frame-${render.frame}.png`,
      )
      if (existsSync(source)) {
        await copyFile(source, path.join(unitDir, `${render.viewId}-frame-${render.frame}.png`))
      }
    }
  }
  const scores = scoreHadalBlindDirectory({ blindDir, scenario })
  const sanitizedUnits = {}
  for (const unitId of Object.keys(scores.units).sort()) {
    const unit = scores.units[unitId]
    sanitizedUnits[unitId] = {
      status: unit.status,
      verdicts: unit.verdicts,
      observed: sanitizeHadalObservedMetrics(unit.observed),
    }
  }
  const scoresPath = path.join(blindDir, 'scores.json')
  writeFileSync(
    scoresPath,
    `${JSON.stringify(sanitizedUnits, null, 2)}\n`,
    'utf8',
  )
  const verdictsByRunId = {}
  const observedByRunId = {}
  const reconciliationByRunId = {}
  for (const [runId, unitId] of Object.entries(mapping)) {
    const run = rawRuns.find((entry) => entry.runId === runId)
    verdictsByRunId[runId] = scores.units[unitId]?.verdicts ?? null
    observedByRunId[runId] = sanitizeHadalObservedMetrics(
      scores.units[unitId]?.observed,
    )
    const verdicts = verdictsByRunId[runId]
    if (!verdicts || !run) continue
    const objectivePreservation = run.armInput?.protectedAudit?.status ?? 'unavailable'
    const finishRevisionMatched =
      run.armInput?.finish?.revision === scenario.requestedFinishRevision
    const conflicts = []
    if (verdicts.preservation === 'pass' && objectivePreservation !== 'preserved') {
      conflicts.push('blind-preservation-pass-objective-audit-changed')
    }
    if (verdicts.preservation !== 'pass' && objectivePreservation === 'preserved') {
      conflicts.push('blind-preservation-not-pass-objective-audit-preserved')
    }
    if (!finishRevisionMatched) conflicts.push('finish-revision-mismatch')
    reconciliationByRunId[runId] = {
      blindPreservationVerdict: verdicts.preservation,
      objectivePreservation,
      finishRevisionMatched,
      conflicts,
      consistent: conflicts.length === 0,
    }
  }
  return {
    mapping,
    verdictsByRunId,
    observedByRunId,
    reconciliationByRunId,
    blindDir,
    rubricPath,
    scoresPath,
    scores,
    adapter: 'deterministic-pixel-rubric',
  }
}

function attachHadalBlindedScores(rawRuns, blinded) {
  for (const run of rawRuns) {
    const verdicts = blinded?.verdictsByRunId?.[run.runId] ?? null
    if (!verdicts) continue
    const reconciliation = blinded?.reconciliationByRunId?.[run.runId] ?? null
    const observed = blinded?.observedByRunId?.[run.runId] ?? null
    run.armInput.blindedScore = {
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      verdicts,
      ...(observed ? { observed } : {}),
      ...(reconciliation ? { reconciliation } : {}),
    }
  }
}

function hadalUnavailableArmInput(armId, failure) {
  return {
    armId,
    status: 'unavailable',
    requestedModel: MODEL_REQUESTED,
    unavailable: {
      code: failure?.code ?? 'arm-not-run',
      reason:
        failure?.reason ??
        'Matched Hadal Garden arm was not run in this capture; no result is claimed.',
      attemptedRealCalls: failure?.attemptedRealCalls ?? 0,
      claimedResult: null,
    },
  }
}

export function buildHadalInputDocument({
  scenario,
  rawRuns,
  armFailures = [],
  note = null,
}) {
  const arms = ['A', 'B', 'C'].map((armId) => {
    const raw = rawRuns.find((run) => run.armId === armId)
    if (raw) return structuredClone(raw.armInput)
    const failure = armFailures.find((entry) => entry.armId === armId)
    return hadalUnavailableArmInput(armId, failure)
  })
  const availableCount = arms.filter((arm) => arm.status === 'available').length
  return {
    schemaVersion: 1,
    kind: 'specialist-benchmark-hadal-model-run',
    synthetic: false,
    attemptedRealCalls: availableCount,
    note:
      note ??
      'Matched live Hadal Garden refinement capture through public native Modler MCP tools; failed or unavailable arms keep explicit unavailable records and no fixture data is presented as model evidence.',
    scenario: {
      id: scenario.id,
      version: scenario.version,
      sourceSha256: scenario.source.sha256,
    },
    inputProvisioning: {
      status: 'verified',
      archiveAvailable: true,
      archiveSha256: scenario.source.sha256,
      checkedBy: 'specialist-benchmark-live',
    },
    arms,
  }
}

function buildHadalUnavailableInput(scenario, reason) {
  return {
    schemaVersion: 1,
    kind: 'specialist-benchmark-hadal-model-run',
    synthetic: false,
    attemptedRealCalls: 0,
    note:
      'Pinned Hadal Garden archive is unavailable; no live arm was attempted and no result is claimed.',
    scenario: {
      id: scenario.id,
      version: scenario.version,
      sourceSha256: scenario.source.sha256,
    },
    inputProvisioning: {
      status: 'unavailable',
      archiveAvailable: false,
      archiveSha256: null,
      reason,
      checkedBy: 'specialist-benchmark-live',
    },
    arms: ['A', 'B', 'C'].map((armId) => ({
      armId,
      status: 'unavailable',
      requestedModel: MODEL_REQUESTED,
      unavailable: {
        code: 'input-archive-unavailable',
        reason: `Pinned Hadal Garden archive is unavailable (${reason}); no ${armId} arm run was attempted and no result is claimed.`,
        attemptedRealCalls: 0,
        claimedResult: null,
      },
    })),
  }
}

function hadalCapabilityGapDocument({ gap, scenario, host = null, editor = null }) {
  return {
    schemaVersion: 1,
    kind: 'specialist-benchmark-hadal-capability-gap',
    capturedAt: isoNow(),
    scenarioId: scenario.id,
    scenarioVersion: scenario.version,
    status: 'unavailable',
    capability: gap.capability ?? 'hadal-live-runner',
    code: gap.code,
    detail: gap.detail,
    unblocks: gap.unblocks ?? null,
    host,
    editor,
  }
}

export async function runHadalScenarioLive(options, io = { stdout: process.stdout }, deps = {}) {
  const scenario = deps.scenario ?? loadHadalScenario()
  const evidenceDir = path.resolve(options.evidenceDir)
  const scratchRoot = path.resolve(options.scratchRoot)
  mkdirSync(evidenceDir, { recursive: true })
  mkdirSync(scratchRoot, { recursive: true })
  let adapter = deps.adapter ?? null
  let isolatedHost = null
  if (!adapter) {
    const wdioTestBuild =
      typeof options.wdioTestBuild === 'string' && options.wdioTestBuild.length > 0
        ? options.wdioTestBuild
        : null
    if (wdioTestBuild) {
      try {
        isolatedHost = provisionIsolatedWdioHost({
          testBuildDir: wdioTestBuild,
          scratchRoot,
        })
      } catch (error) {
        const gap =
          error instanceof HadalCapabilityError
            ? error.gap
            : isolatedWdioGap(
                error instanceof Error ? error.message : 'isolated wdio test build is invalid',
              )
        writeJson(
          path.join(evidenceDir, 'capability-gap.json'),
          hadalCapabilityGapDocument({ gap, scenario }),
        )
        if (error instanceof HadalCapabilityError) throw error
        throw new HadalCapabilityError(gap.code, gap.detail, gap)
      }
      adapter = createDefaultHadalAdapter({
        wdioTestBuild,
        scratchRoot,
        isolatedHost,
      })
    } else {
      adapter = createDefaultHadalAdapter()
    }
  }
  if (!options.app && !isolatedHost) throw new Error('--app is required')
  const appPath = isolatedHost ? isolatedHost.appPath : path.resolve(options.app)
  const helperPath = options.helper
    ? path.resolve(options.helper)
    : path.join(appPath, 'Contents', 'MacOS', 'modler-mcp')

  const provisioning = checkHadalInputProvisioning({ scenarioDoc: scenario })
  if (provisioning.status === 'altered-source') {
    const error = hadalArmError('source-digest-mismatch', 'source input digest mismatch')
    throw error
  }
  if (provisioning.status === 'unavailable') {
    const input = buildHadalUnavailableInput(scenario, provisioning.reason)
    const report = buildHadalReport(input, { scenarioDoc: scenario })
    validateHadalReport(report, scenario)
    writeJson(path.resolve(options.reportOut), report)
    io.stdout.write(`captured unavailable Hadal report: ${path.resolve(options.reportOut)}\n`)
    return 1
  }

  const capability = await checkHadalCapabilities({
    adapter,
    options,
    appPath,
    helperPath,
    scenario,
  })
  if (!capability.ok) {
    try {
      await adapter.closeHost?.()
    } catch {
      // Ignore cleanup failure on capability rejection.
    }
    writeJson(
      path.join(evidenceDir, 'capability-gap.json'),
      hadalCapabilityGapDocument({ gap: capability, scenario }),
    )
    throw new HadalCapabilityError(capability.code, capability.detail, capability)
  }
  let host
  let editor
  try {
    host = await adapter.readHostIdentity()
    editor = await adapter.readEditorIdentity(appPath)
  } catch (error) {
    try {
      await adapter.closeHost?.()
    } catch {
      // Ignore cleanup failure.
    }
    const gap = {
      ok: false,
      code: 'host-identity-unavailable',
      capability: 'host-and-editor-identity',
      detail: safeReportText(error instanceof Error ? error.message : 'host identity failed', 'host identity failed', 240),
      unblocks: 'Provide readable host host identity and app bundle metadata.',
    }
    writeJson(
      path.join(evidenceDir, 'capability-gap.json'),
      hadalCapabilityGapDocument({ gap, scenario }),
    )
    throw new HadalCapabilityError(gap.code, gap.detail, gap)
  }
  const expected = {
    buildId: options.expectedBuildId,
    fingerprint: options.expectedFingerprint,
    binarySha256: options.expectedBinarySha256,
  }
  const sequence = options.sequence.split(',')
  const fullMatchedSet = ['A', 'B', 'C'].every((armId) => sequence.includes(armId))
  const armOccurrences = {}
  const rawRuns = []
  const armFailures = []
  const capturedOrder = []
  const baselineIdentities = []
  let firstBaselineIdentity = null
  const writeBaselineIdentities = () => {
    const captured = baselineIdentities.filter((entry) => entry.status === 'captured')
    const mismatched = baselineIdentities.some((entry) => entry.status === 'mismatch')
    writeJson(path.join(evidenceDir, 'baseline-identities.json'), {
      schemaVersion: 1,
      kind: 'specialist-benchmark-hadal-baseline-identities',
      scenarioId: scenario.id,
      sourceSha256: scenario.source.sha256,
      exactMatch:
        captured.length > 0 &&
        !mismatched &&
        captured.every(
          (entry) => !firstBaselineIdentity || entry.digest === firstBaselineIdentity.digest,
        ),
      firstDigest: firstBaselineIdentity?.digest ?? null,
      arms: baselineIdentities,
    })
  }
  for (let orderIndex = 0; orderIndex < sequence.length; orderIndex += 1) {
    const armId = sequence[orderIndex]
    armOccurrences[armId] = (armOccurrences[armId] ?? 0) + 1
    const replicate = armOccurrences[armId]
    const runId = `${armId}-r${replicate}`
    capturedOrder.push(runId)
    const runPath = path.join(evidenceDir, 'runs', runId, 'run.json')
    const existing = options.useExisting ? readJsonFile(runPath, null) : null
    if (existing) {
      if (existing.baselineIdentity?.digest) {
        const existingDigest = existing.baselineIdentity.digest
        if (firstBaselineIdentity && existingDigest !== firstBaselineIdentity.digest) {
          baselineIdentities.push({
            runId,
            armId,
            status: 'mismatch',
            digest: existingDigest,
            identity: existing.baselineIdentity,
            expectedDigest: firstBaselineIdentity.digest,
          })
          armFailures.push({
            armId,
            code: 'baseline-identity-mismatch',
            reason: `reused arm ${runId} baseline identity does not match the first captured baseline`,
            attemptedRealCalls: 0,
          })
          writeBaselineIdentities()
          continue
        }
        if (!firstBaselineIdentity) {
          firstBaselineIdentity = { digest: existingDigest }
        }
        baselineIdentities.push({
          runId,
          armId,
          status: 'captured',
          digest: existingDigest,
          identity: existing.baselineIdentity,
        })
        writeBaselineIdentities()
      }
      console.error(`[hadal] reusing ${runId}`)
      rawRuns.push(existing)
      continue
    }
    console.error(`[hadal] starting ${runId} (order ${orderIndex + 1}/${sequence.length})`)
    let copy = null
    let fatal = null
    let failureCode = null
    try {
      copy = stageHadalDisposableCopy({
        scenario,
        scratchRoot,
        runId,
      })
      const opened = await openHadalDisposableCopy({
        adapter,
        copyPath: copy.copyPath,
        helperPath,
        scenario,
        appPath,
        runId,
      })
      const baseline = await collectHadalBaseline({
        adapter,
        helperPath,
        scenario,
        runId,
        summary: opened.summary,
        renderDir: path.join(evidenceDir, 'runs', runId, 'baseline-renders'),
      })
      const baselineIdentity = buildHadalBaselineIdentity({
        baseline,
        opened,
        copy,
        scenario,
      })
      const identityRecord = {
        runId,
        armId,
        status: 'captured',
        digest: baselineIdentity.digest,
        identity: { digest: baselineIdentity.digest, ...baselineIdentity.identity },
      }
      if (firstBaselineIdentity && firstBaselineIdentity.digest !== baselineIdentity.digest) {
        baselineIdentities.push({
          ...identityRecord,
          status: 'mismatch',
          expectedDigest: firstBaselineIdentity.digest,
        })
        writeBaselineIdentities()
        throw hadalArmError(
          'baseline-identity-mismatch',
          `arm ${runId} baseline identity does not match the first captured baseline`,
          { attemptedRealCalls: 0 },
        )
      }
      if (!firstBaselineIdentity) firstBaselineIdentity = baselineIdentity
      baselineIdentities.push(identityRecord)
      writeBaselineIdentities()
      const runDeadline = Date.now() + (scenario.budget.maxWallMs ?? 900000)
      const raw =
        armId === 'C'
          ? await runHadalIsolatedArm({
              runId,
              replicate,
              scenario,
              options,
              adapter,
              helperPath,
              evidenceDir,
              scratchRoot,
              host,
              opened,
              baseline,
              baselineIdentity,
              runDeadline,
            })
          : await runHadalSingleContextArm({
              armId,
              runId,
              replicate,
              scenario,
              options,
              adapter,
              helperPath,
              evidenceDir,
              scratchRoot,
              host,
              opened,
              baseline,
              baselineIdentity,
              runDeadline,
            })
      rawRuns.push(raw)
      console.error(`[hadal] finished ${runId} status=${raw.runLive?.status ?? 'unknown'}`)
    } catch (error) {
      if (error instanceof HadalCapabilityError) {
        writeJson(
          path.join(evidenceDir, 'capability-gap.json'),
          hadalCapabilityGapDocument({ gap: error.gap ?? error, scenario, host, editor }),
        )
        fatal = error
      } else if (
        error?.code === 'source-digest-mismatch' ||
        error?.code === 'disposable-copy-mismatch'
      ) {
        fatal = error
      } else {
        failureCode = typeof error?.code === 'string' ? error.code : 'arm-failed'
        const failure = {
          armId,
          code: failureCode,
          reason: safeReportText(
            error instanceof Error ? error.message : 'arm failed',
            'arm failed',
            360,
          ),
          attemptedRealCalls: Number.isSafeInteger(error?.attemptedRealCalls)
            ? error.attemptedRealCalls
            : 0,
        }
        armFailures.push(failure)
        console.error(`[hadal] arm ${runId} unavailable: ${failure.code}`)
      }
    } finally {
      try {
        await adapter.closeHost?.({ runId, armId })
      } catch (cleanupError) {
        if (!fatal) {
          fatal = hadalArmError(
            typeof cleanupError?.code === 'string' ? cleanupError.code : 'host-cleanup-failed',
            safeReportText(
              cleanupError instanceof Error ? cleanupError.message : 'isolated host cleanup failed',
              'isolated host cleanup failed',
              240,
            ),
            { attemptedRealCalls: 0 },
          )
        }
      }
      if (copy) {
        try {
          discardHadalDisposableCopy({
            copyDir: copy.copyDir,
            sourcePath: copy.sourcePath,
            expectedSha256: copy.expectedSha256,
            scratchRoot,
          })
        } catch (discardError) {
          if (discardError?.code === 'source-digest-mismatch') fatal = discardError
        }
      }
      if (!baselineIdentities.some((entry) => entry.runId === runId)) {
        baselineIdentities.push({
          runId,
          armId,
          status: 'unavailable',
          code: failureCode ?? fatal?.code ?? 'not-captured',
        })
      }
      writeBaselineIdentities()
    }
    if (fatal) throw fatal
  }
  if (!fullMatchedSet) {
    writeJson(path.join(evidenceDir, 'captured-hadal-partial.json'), {
      schemaVersion: 1,
      kind: 'specialist-benchmark-hadal-live-partial',
      scenarioId: scenario.id,
      sequence,
      capturedOrder,
      armFailures,
      availableRunIds: rawRuns.map((run) => run.runId),
    })
    io.stdout.write('captured partial Hadal arm set; report not built\n')
    return 0
  }
  if (options.skipBlinded) {
    throw new HadalCapabilityError(
      'blinded-rubric-required',
      'Hadal matched report requires blinded rubric verdicts; --skip-blinded is unsupported in Hadal mode.',
      {
        capability: 'blinded-rubric',
        unblocks: 'Run without --skip-blinded or configure a blinded scorer adapter.',
      },
    )
  }
  if (rawRuns.length === 0) {
    writeJson(path.join(evidenceDir, 'arm-failures.json'), {
      schemaVersion: 1,
      kind: 'specialist-benchmark-hadal-arm-failures',
      scenarioId: scenario.id,
      armFailures,
    })
    console.error('[hadal] no matched arm produced usable evidence; no report emitted')
    return 1
  }
  const blinded = await runHadalBlindedScoring({
    rawRuns,
    scenario,
    evidenceRoot: evidenceDir,
    adapter,
  })
  attachHadalBlindedScores(rawRuns, blinded)
  const input = buildHadalInputDocument({
    scenario,
    rawRuns,
    armFailures,
    note: null,
  })
  const report = buildHadalReport(input, { scenarioDoc: scenario })
  validateHadalReport(report, scenario)
  writeJson(path.resolve(options.reportOut), report)
  writeJson(path.join(evidenceDir, 'captured-hadal-input.json'), input)
  io.stdout.write(`captured live Hadal report: ${path.resolve(options.reportOut)}\n`)
  return 0
}

export async function runHadalLive(argv, io = { stdout: process.stdout }, deps = {}) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
  options.hadal = true
  return runHadalScenarioLive(options, io, deps)
}

async function runBlindedScoring({ rawRuns, brief, evidenceRoot }) {
  const blindRoot = path.join(evidenceRoot, 'blind', String(Date.now()))
  mkdirSync(blindRoot, { recursive: true })
  const rubric = brief.blindedRubric
  if (!rubric) fail('brief missing blinded rubric')
  const rubricPath = path.join(blindRoot, 'blind-rubric.json')
  writeFileSync(rubricPath, `${JSON.stringify({ schemaVersion: 1, ...rubric }, null, 2)}\n`, 'utf8')
  const mapping = {}
  const ordered = [...rawRuns].sort(() => 0.5 - Math.random())
  for (const run of ordered) {
    const unitId = `unit-${randomBytes(6).toString('hex')}`
    mapping[run.runId] = unitId
    const unitDir = path.join(blindRoot, unitId)
    mkdirSync(unitDir, { recursive: true })
    for (const target of brief.viewTargets) {
      const source = path.join(evidenceRoot, 'runs', run.runId, 'renders', `${target.id}.png`)
      if (existsSync(source)) {
        await copyFile(source, path.join(unitDir, `${target.id}.png`))
      }
    }
  }
  const scoresPath = path.join(blindRoot, 'scores.json')
  const scorer = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts', 'benchmark', 'deepseek-compact-blinded.mjs'),
      '--blind-dir',
      blindRoot,
      '--rubric',
      rubricPath,
      '--out',
      scoresPath,
    ],
    { cwd: ROOT, encoding: 'utf8', timeout: 120000 },
  )
  if (scorer.status !== 0) {
    return {
      mapping,
      blindedEvaluation: {
        kind: 'deepseek-compact-blinded-evaluation',
        status: 'unavailable',
        reason: 'blinded-scorer-failed',
        blinded: true,
        sawRunIdentity: false,
        sawBuildIdentity: false,
        units: {},
      },
      scores: null,
    }
  }
  const scores = JSON.parse(await readFile(scoresPath, 'utf8'))
  const unitIds = Object.keys(scores.units)
  const scoredCount = unitIds.filter((id) => scores.units[id].score !== null).length
  const status =
    scoredCount === unitIds.length && unitIds.length > 0
      ? 'scored'
      : scoredCount > 0
        ? 'partial'
        : 'unavailable'
  const orderDigest = sha256Hex(
    JSON.stringify(
      Object.entries(mapping).sort(([left], [right]) => left.localeCompare(right)),
    ),
  )
  return {
    mapping,
    scores,
    blindedEvaluation: {
      kind: 'deepseek-compact-blinded-evaluation',
      status,
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      reviewMethod: {
        type: 'deterministic-pixel-rubric',
        visionReviewer: {
          status: 'unavailable',
          reason:
            'no separate vision-capable reviewer model configured; deterministic unlabeled pixel rubric scored blind copies',
        },
      },
      labelRandomization: {
        method:
          'Opaque randomized unit folders created after capture; scorer saw only blind directory and rubric without model, arm, build or run identity.',
        orderDigest,
      },
      rubric: {
        id: rubric.id,
        criteria: rubric.criteria.map((criterion) => criterion.id),
        requiredViews: [...rubric.requiredViews],
      },
      units: scores.units,
    },
  }
}

function buildLiveDocument({ options, brief, host, editor, rawRuns, blinded }) {
  const sequence = options.sequence.split(',')
  const trialsByArm = {}
  for (const armId of sequence) trialsByArm[armId] = (trialsByArm[armId] ?? 0) + 1
  const trials = Math.min(...Object.values(trialsByArm))
  const designLabel =
    options.designLabel ??
    sequence.reduce((acc, arm, idx) => {
      const trialIndex = sequence.slice(0, idx + 1).filter((entry) => entry === arm).length
      return `${acc}${trialIndex > 1 ? `${arm}${trialIndex}` : arm}`
    }, '')
  const liveRuns = rawRuns.map((run) => {
    const unitId = blinded.mapping[run.runId] ?? null
    const unit = unitId ? blinded.blindedEvaluation.units?.[unitId] : null
    return {
      ...run.runLive,
      blindedUnitId: unitId,
      blindedScore: unit?.score ?? null,
      blindedStatus: unit?.status ?? 'unavailable',
      armHelper: run.armInput?.helper ?? null,
      armCapabilities: run.armInput?.capabilities ?? null,
    }
  })
  const liveMissing = [
    'vision-reviewer:unavailable:no-separate-vision-capable-reviewer-configured',
  ]
  for (const run of liveRuns) {
    for (const entry of run.missingTelemetry ?? []) liveMissing.push(`${run.armId}:${entry}`)
  }
  const liveEvaluation = {
    kind: 'specialist-benchmark-live-evaluation',
    schemaVersion: 1,
    evidenceProvenance: 'live-model-run',
    implementation: 'scripts/benchmark/specialist-benchmark-live.mjs',
    capturedAt: isoNow(),
    host,
    editor,
    model: MODEL,
    protocolVersion: PROTOCOL_VERSION,
    helperIdentity: {
      buildId: options.expectedBuildId,
      catalogFingerprint: options.expectedFingerprint,
      binarySha256: options.expectedBinarySha256,
      profile: 'release',
      catalogProfile: 'compact',
      toolCount: EXPECTED_HELPER.toolCount,
      toolsListWireBytes: EXPECTED_HELPER.toolsListWireBytes,
    },
    budget: {
      maxCalls: brief.budget.maxCalls,
      maxWallMs: brief.budget.maxWallMs,
    },
    sampleSize: {
      sequence,
      designLabel,
      trials,
      runsPerArm: Math.min(...Object.values(trialsByArm)),
      totalRuns: rawRuns.length,
      counterbalanced: trials > 1,
      runsByArm: Object.fromEntries(
        Object.keys(trialsByArm).sort().map((armId) => [
          armId,
          rawRuns.filter((run) => run.armId === armId).length,
        ]),
      ),
      note:
        'Descriptive matched live sample; sample size is reported exactly and no statistical significance is claimed.',
    },
    design: {
      sameBriefSet: true,
      sameHelperBuild: true,
      sameHost: true,
      sameModelVariant: true,
      sameBudget: true,
      sameModelAllRoles: true,
      modes: {
        A: 'ordinary-compact single context, deliverable prompt only',
        B: 'staged-single-context trusted guided specialist config, same compact catalog/tool access',
        C: 'staged-isolated-specialists fresh role-configured contexts, sequential single writer, fresh read-only reviewer',
      },
      orderNote:
        trials > 1
          ? `Counterbalanced sequence ${sequence.join(' -> ')}`
          : `Single balanced completion sequence ${sequence.join(' -> ')}`,
    },
    runs: liveRuns,
    blindedEvaluation: blinded.blindedEvaluation,
    unitMapping: blinded.mapping,
    missingTelemetry: liveMissing,
    recommendationBasis: {
      note: 'Measured facts are published below; read docs/specialist-benchmark.md for the challenge-facing recommendation and limitations.',
    },
  }
  const armInputs = rawRuns.map((run) => {
    const arm = structuredClone(run.armInput)
    return arm
  })
  for (const arm of armInputs) {
    if (arm.liveCapture) {
      arm.liveCapture.reportedRunIds = liveRuns
        .filter((run) => run.armId === arm.armId)
        .map((run) => run.runId)
    }
  }
  return {
    schemaVersion: 1,
    kind: 'specialist-benchmark-model-run',
    synthetic: false,
    attemptedRealCalls: armInputs.reduce(
      (sum, arm) => sum + (arm.liveCapture?.realSessionCount ?? 0),
      0,
    ),
    note:
      'Matched live DeepSeek A/B/C evaluation captured from real OpenCode CLI sessions on fresh disposable blank native projects. No fixture data is presented as model output.',
    brief: { id: brief.id, promptSha256: brief.promptSha256 },
    liveEvaluation,
    arms: armInputs,
  }
}

export async function runLive(argv, io = { stdout: process.stdout }, deps = {}) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (options.hadal) return runHadalScenarioLive(options, io, deps)
  if (!options.app) throw new Error('--app is required')
  const appPath = path.resolve(options.app)
  const helperPath = options.helper
    ? path.resolve(options.helper)
    : path.join(appPath, 'Contents', 'MacOS', 'modler-mcp')
  const brief = loadSpecialistBrief(path.resolve(options.brief))
  const evidenceDir = path.resolve(options.evidenceDir)
  const scratchRoot = path.resolve(options.scratchRoot)
  mkdirSync(evidenceDir, { recursive: true })
  mkdirSync(scratchRoot, { recursive: true })
  const host = readHostIdentity()
  const editor = await readEditorIdentity(appPath)
  const sequence = options.sequence.split(',')
  const armOccurrences = {}
  const rawRuns = []
  options.app = appPath
  for (let orderIndex = 0; orderIndex < sequence.length; orderIndex += 1) {
    const armId = sequence[orderIndex]
    armOccurrences[armId] = (armOccurrences[armId] ?? 0) + 1
    const replicate = armOccurrences[armId]
    const runId = `${armId}-r${replicate}`
    const runPath = path.join(evidenceDir, 'runs', runId, 'run.json')
    const existing = options.useExisting ? readJsonFile(runPath, null) : null
    if (existing) {
      console.error(`[live] reusing ${runId}`)
      rawRuns.push(existing)
      continue
    }
    console.error(`[live] starting ${runId} (order ${orderIndex + 1}/${sequence.length})`)
    const runDeadline = Date.now() + (brief.budget.maxWallMs ?? 900000)
    let raw
    if (armId === 'C') {
      raw = await runIsolatedArm({
        runId,
        replicate,
        options,
        brief,
        helperPath,
        evidenceDir,
        scratchRoot,
        host,
        editor,
        runDeadline,
      })
    } else {
      raw = await runSingleContextArm({
        armId,
        runId,
        replicate,
        options,
        brief,
        helperPath,
        evidenceDir,
        scratchRoot,
        host,
        editor,
        runDeadline,
      })
    }
    console.error(`[live] finished ${runId} status=${raw.runLive?.status ?? 'unknown'}`)
    rawRuns.push(raw)
  }
  let blinded = {
    mapping: {},
    blindedEvaluation: {
      kind: 'deepseek-compact-blinded-evaluation',
      status: 'unavailable',
      reason: 'skipped',
      blinded: true,
      sawRunIdentity: false,
      sawBuildIdentity: false,
      units: {},
    },
  }
  if (!options.skipBlinded) {
    blinded = await runBlindedScoring({ rawRuns, brief, evidenceRoot: evidenceDir })
  }
  const document = buildLiveDocument({ options, brief, host, editor, rawRuns, blinded })
  writeJson(path.join(evidenceDir, 'captured-document.json'), document)
  if (sequence.length < 3 || new Set(sequence).size < 3) {
    io.stdout.write('captured partial arm set; report not built\n')
    return 0
  }
  const report = buildSpecialistReport(document, { briefDoc: brief })
  validateSpecialistReport(report, brief)
  writeJson(path.resolve(options.reportOut), report)
  io.stdout.write(`captured live A/B/C report: ${path.resolve(options.reportOut)}\n`)
  return 0
}

async function main() {
  try {
    process.exitCode = await runLive(process.argv.slice(2))
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : 'live capture failed'}`)
    process.exitCode = 1
  }
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) main()
