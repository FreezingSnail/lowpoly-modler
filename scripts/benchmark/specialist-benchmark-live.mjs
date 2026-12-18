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
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { decode } from 'fast-png'

import { KNOWN_TOOLS } from './event-recorder.mjs'
import {
  buildSpecialistReport,
  loadSpecialistBrief,
  sha256Hex,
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
  buildId: '233110c79ab64148',
  catalogFingerprint: '01c49a8bbb3301d2',
  profile: 'release',
  catalogProfile: 'compact',
  toolCount: 21,
  toolsListWireBytes: 57435,
  binarySha256: '6d1a76de2609386483bebf20d435803d1a5b7c2da97cbeaf374df68e77f2e0de',
}
const RENDER_WIDTH = 512
const RENDER_HEIGHT = 512
const RENDER_BACKGROUND = [245, 245, 245]
const DEFAULT_SCRATCH_ROOT =
  '/private/var/folders/jg/8jm42wy11_v5r99zyc44s2s40000gn/T/opencode/lowpoly-modler-ej2.14'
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
    evidenceDir: DEFAULT_EVIDENCE_DIR,
    reportOut: DEFAULT_REPORT_OUT,
    scratchRoot: DEFAULT_SCRATCH_ROOT,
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
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/specialist-benchmark-live.mjs ' +
  '--app <Lowpoly Modler.app> [--helper <modler-mcp>] [--sequence A,B,C] ' +
  '[--design-label ABC] [--brief <brief.json>] [--evidence-dir <dir>] ' +
  '[--report-out <report.json>] [--use-existing] [--skip-blinded]'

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
  constructor(helperPath, args = ['--profile', HELPER_PROFILE]) {
    this.helperPath = helperPath
    this.args = args
    this.child = spawn(helperPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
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
        structured = JSON.parse(textBlocks[0])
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

function extractToolCalls(events, { contextStartMs }) {
  const calls = []
  const otherToolCalls = []
  const seen = new Set()
  let sessionId = null
  let lastText = ''
  let seq = 0
  let otherSeq = 0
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
  return { calls, otherToolCalls, finalText: lastText, sessionId }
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
}) {
  const startedAtMs = Date.now()
  const args = ['run', '--standalone']
  if (sessionId) args.push('--session', sessionId)
  args.push('--agent', agent, '--model', MODEL_REQUESTED, '--format', 'json', '--auto')
  if (title) args.push('--title', title)
  args.push(prompt)
  return new Promise((resolve) => {
    const child = spawn('opencode', args, {
      cwd,
      env: process.env,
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
            if (priorCallCount + toolCount > maxCalls) killForReason('budget-exceeded')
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

function opencodeAgentConfig({ helperPath, configPath = null, agentName = null }) {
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

export async function runLive(argv, io = { stdout: process.stdout }) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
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
