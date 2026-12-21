#!/usr/bin/env node
/**
 * Live capture script for the matched DeepSeek compact-build benchmark.
 *
 * It never fabricates model data: each trial launches a fresh blank Modler app
 * project, runs one real OpenCode session with two user turns (initial brief
 * plus correction) against the selected compact helper binary, records the
 * session JSONL tool calls and usage, then inspects/renders the final scene
 * through the public bundle helper, scores randomized unlabeled renders with
 * the deterministic blinded rubric, and builds the validated report.
 *
 *   node scripts/benchmark/deepseek-compact-capture.mjs \
 *     --app "/path/to/Lowpoly Modler.app" \
 *     --prior-helper "/path/to/prior/modler-mcp" \
 *     --updated-helper "/path/to/bundled/modler-mcp" \
 *     [--repeats 1] [--arms prior-compact,updated-compact]
 *
 * Helper/app paths are runtime arguments and never written into the report.
 */
import { inspectionData } from '../inspection-result.mjs'
import { createModelingSession } from '../modeling-session.mjs'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { decode } from 'fast-png'

import { probeHelperIdentity } from './five-prompt-paired.mjs'
import {
  BUILD_BENCHMARK_KINDS,
  DEFAULT_BRIEF_PATH,
  buildReport,
  formatReport,
  loadBrief,
  sha256Text,
  stableJson,
  validateReport,
} from './deepseek-compact-build.mjs'
import { KNOWN_TOOLS } from './event-recorder.mjs'

const HERE = new URL('./', import.meta.url)
const ROOT = path.resolve(fileURLToPath(new URL('../../', HERE)))
const KNOWN_TOOL_SET = new Set(KNOWN_TOOLS)
const HELPER_PROFILE = 'compact'
const PROTOCOL_VERSION = '2025-11-25'
const RENDER_WIDTH = 512
const RENDER_HEIGHT = 512
const RENDER_BACKGROUND = [245, 245, 245]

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

function parseArgs(argv) {
  const options = {
    app: null,
    priorHelper: null,
    updatedHelper: null,
    brief: DEFAULT_BRIEF_PATH,
    evidenceDir: path.join(ROOT, 'evidence', 'lowpoly-modler-2uz.11'),
    reportOut: path.join(ROOT, 'scripts', 'benchmark', 'deepseek-compact-build-report.json'),
    repeats: 1,
    arms: ['prior-compact', 'updated-compact'],
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (
      arg === '--app' ||
      arg === '--prior-helper' ||
      arg === '--updated-helper' ||
      arg === '--brief' ||
      arg === '--evidence-dir' ||
      arg === '--report-out' ||
      arg === '--repeats' ||
      arg === '--arms'
    ) {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      if (arg === '--app') options.app = value
      if (arg === '--prior-helper') options.priorHelper = value
      if (arg === '--updated-helper') options.updatedHelper = value
      if (arg === '--brief') options.brief = value
      if (arg === '--evidence-dir') options.evidenceDir = value
      if (arg === '--report-out') options.reportOut = value
      if (arg === '--repeats') {
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10) {
          throw new Error('invalid repeats')
        }
        options.repeats = parsed
      }
      if (arg === '--arms') {
        const arms = value
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean)
        if (
          arms.length === 0 ||
          arms.some((arm) => !['prior-compact', 'updated-compact'].includes(arm))
        ) {
          throw new Error('invalid arms')
        }
        options.arms = arms
      }
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

const USAGE =
  'Usage: node scripts/benchmark/deepseek-compact-capture.mjs ' +
  '--app <Lowpoly Modler.app> --prior-helper <modler-mcp> --updated-helper <modler-mcp> ' +
  '[--brief <brief.json>] [--evidence-dir <dir>] [--report-out <report.json>] ' +
  '[--repeats <n>] [--arms prior-compact,updated-compact]'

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
  await sleep(600)
  // A second pass catches a helper respawned by the host during shutdown.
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
    this.stderr = ''
    this.records = []
    this.modeling = createModelingSession({ callTool: (...callArgs) => this.callTool(...callArgs), client: 'deepseek-compact-capture' })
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
            // Ignore non-JSON diagnostics; stdout is normally protocol-only.
          }
        }
        index = this.buffer.indexOf('\n')
      }
    })
    this.child.stderr.on('data', (chunk) => {
      this.stderr = `${this.stderr}${chunk.toString('utf8')}`.slice(-4000)
    })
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

  request(method, params, timeoutMs = 60000) {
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
      clientInfo: { name: 'deepseek-compact-capture', version: '1' },
    })
    if (!response.result) throw new Error('mcp-initialize-failed')
    this.send({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    })
    return response.result
  }

  async callTool(tool, args, timeoutMs = 90000) {
    const startedAt = Date.now()
    const response = await this.request(
      'tools/call',
      { name: tool, arguments: args },
      timeoutMs,
    )
    const elapsedMs = Date.now() - startedAt
    if (response.error) {
      throw new Error('mcp-tool-protocol-error')
    }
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
    const inputText = stableJson(args)
    const outputText =
      textBlocks.length > 0 ? textBlocks.join('\n') : imageBlocks.length > 0 ? '[image]' : ''
    this.records.push({
      tool,
      inputBytes: Buffer.byteLength(inputText, 'utf8'),
      outputBytes: Buffer.byteLength(outputText, 'utf8'),
      elapsedMs,
      errorCode,
    })
    return {
      isError: result.isError === true,
      errorCode,
      content,
      textBlocks,
      text: textBlocks.join('\n'),
      structuredContent: structured,
      images: imageBlocks,
      elapsedMs,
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
    const cacheableKind = ['keys', 'clips', 'cameras', 'parts', 'groups', 'camera-keys'].includes(args?.query?.kind)
    const result = cacheableKind
      ? await client.modeling.call(tool, args, { pinned: true })
      : await client.callTool(tool, args)
    if (result.isError) {
      return { error: result.errorCode ?? 'tool-error', items, structured: firstStructured }
    }
    const structured = result.structuredContent
    if (page === 0) firstStructured = structured
    if (structured && Array.isArray(structured.items)) {
      items.push(...structured.items)
    }
    const next = structured?.nextCursor ?? null
    if (next === null || next === undefined) break
    cursor = next
  }
  return { error: null, items, structured: firstStructured }
}

function parseJsonMaybe(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'object') return value
  if (typeof value !== 'string') return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function parseErrorCodeFromText(value) {
  const parsed = parseJsonMaybe(value)
  if (parsed && typeof parsed.code === 'string' && /^[a-z][a-z0-9-]*$/.test(parsed.code)) {
    return parsed.code
  }
  if (typeof value === 'string') {
    const match = /"code"\s*:\s*"([a-z][a-z0-9-]*)"/.exec(value)
    if (match) return match[1]
  }
  return 'tool-error'
}

function parseOpencodeLines(text) {
  const events = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue
    try {
      const event = JSON.parse(line)
      events.push(event)
    } catch {
      // Ignore non-JSON CLI diagnostics.
    }
  }
  return events
}

function extractToolCalls(events, { turn, sessionStartMs, startSeq, failedMap }) {
  const calls = []
  const otherToolCalls = []
  const seenIds = new Set()
  let seq = startSeq
  let nextOtherSeq = 0
  let lastText = ''
  let sessionId = null
  for (const event of events) {
    if (typeof event.sessionID === 'string' && sessionId === null) sessionId = event.sessionID
    if (event.type === 'text' && typeof event.part?.text === 'string') {
      lastText = event.part.text
    }
    if (event.type !== 'tool_use') continue
    const part = event.part ?? {}
    const state = part.state ?? {}
    const id = part.id ?? part.callID ?? `${event.timestamp ?? 0}:${seq}`
    if (seenIds.has(id)) continue
    seenIds.add(id)
    const rawTool = typeof part.tool === 'string' ? part.tool : ''
    const tool = rawTool.startsWith('lowpoly_modler_')
      ? rawTool.slice('lowpoly_modler_'.length)
      : rawTool
    const input = state.input ?? {}
    let output = ''
    let status = 'other'
    let errorCode = null
    if (state.status === 'completed') {
      status = 'completed'
      output =
        typeof state.output === 'string'
          ? state.output
          : state.output === undefined || state.output === null
            ? ''
            : JSON.stringify(state.output)
    } else if (state.status === 'error') {
      status = 'error'
      const rawError = state.error ?? state.output ?? ''
      output =
        typeof rawError === 'string' ? rawError : JSON.stringify(rawError)
      errorCode = parseErrorCodeFromText(rawError)
    } else {
      status = 'other'
      output =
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
          : sessionStartMs
    const endMs =
      typeof state.time?.end === 'number'
        ? state.time.end
        : typeof event.timestamp === 'number'
          ? event.timestamp
          : startMs
    const elapsedMs = Math.max(0, endMs - startMs)
    const offsetMs = Math.max(0, startMs - sessionStartMs)
    if (!KNOWN_TOOL_SET.has(tool)) {
      let otherStatus = status
      let otherErrorCode = errorCode
      if (otherStatus === 'completed' && /^Error:/i.test(output)) {
        otherStatus = 'error'
        otherErrorCode = 'host-tool-error'
      }
      otherToolCalls.push({
        seq: nextOtherSeq,
        turn,
        tool: tool || 'unknown-tool',
        status: otherStatus,
        errorCode: otherErrorCode,
        elapsedMs,
      })
      nextOtherSeq += 1
      continue
    }
    const key = `${tool}|${stableJson(input)}`
    let retryOf = null
    if (failedMap.has(key)) {
      retryOf = failedMap.get(key)
      if (status !== 'error') failedMap.delete(key)
    }
    if (status === 'error') failedMap.set(key, seq)
    calls.push({
      seq,
      turn,
      tool,
      input,
      output,
      status,
      errorCode,
      elapsedMs,
      offsetMs,
      retryOf,
    })
    seq += 1
  }
  return { calls, otherToolCalls, lastText, sessionId, nextSeq: seq, nextOtherSeq }
}

function usageFromEvents(events) {
  const usage = {
    status: 'unavailable',
    inputTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    costUsd: null,
    reason: 'no-step-finish-usage',
  }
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
  if (!saw) return usage
  return {
    status: 'measured',
    inputTokens: input,
    outputTokens: output,
    reasoningTokens: reasoning,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: input + output + reasoning,
    costUsd: costRecorded ? cost : null,
    reason: null,
  }
}

function usageFromExport(exportInfo, fallback) {
  const tokens = exportInfo?.tokens
  if (!tokens || typeof tokens !== 'object') return fallback
  const inputTokens = Number.isFinite(tokens.input) ? tokens.input : null
  const outputTokens = Number.isFinite(tokens.output) ? tokens.output : null
  const reasoningTokens = Number.isFinite(tokens.reasoning) ? tokens.reasoning : null
  const cacheReadTokens = Number.isFinite(tokens.cache?.read) ? tokens.cache.read : null
  const cacheWriteTokens = Number.isFinite(tokens.cache?.write) ? tokens.cache.write : null
  if (inputTokens === null && outputTokens === null) return fallback
  const totalTokens =
    inputTokens !== null || outputTokens !== null || reasoningTokens !== null
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (reasoningTokens ?? 0)
      : null
  const costUsd =
    typeof exportInfo?.cost === 'number' && Number.isFinite(exportInfo.cost)
      ? exportInfo.cost
      : fallback.costUsd
  return {
    status: 'measured',
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    costUsd,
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
  modelRequested,
  prompt,
  title,
  sessionId,
  rawLogPath,
  stderrPath,
  deadlineMs,
  maxCalls,
  priorCallCount,
}) {
  const startedAtMs = Date.now()
  const args = ['run']
  if (sessionId) args.push('--session', sessionId)
  args.push(
    '--agent',
    'build',
    '--model',
    modelRequested,
    '--format',
    'json',
    '--auto',
  )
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
    let toolCount = 0
    let killedReason = null
    let settled = false
    let outputText = ''
    const finish = (extra = {}) => {
      if (settled) return
      settled = true
      clearInterval(timer)
      try {
        writeFileSync(rawLogPath, outputText, 'utf8')
        writeFileSync(stderrPath, stderr, 'utf8')
      } catch {
        // Evidence write failures are reported by the caller through paths.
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
        sessionId: null,
        ...extra,
      })
    }
    const killForReason = (reason) => {
      if (killedReason) return
      killedReason = reason
      try {
        child.kill('SIGTERM')
      } catch {
        // Child already exited.
      }
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Child already exited.
          }
        }
      }, 1500)
    }
    const processLine = (line) => {
      if (line.trim().length === 0) return
      try {
        const event = JSON.parse(line)
        if (event.type === 'tool_use') {
          toolCount += 1
          if (priorCallCount + toolCount > maxCalls) {
            killForReason('budget-exceeded')
          }
        }
      } catch {
        // Diagnostic noise.
      }
    }
    const timer = setInterval(() => {
      if (Date.now() >= deadlineMs && !killedReason) {
        killForReason('timeout')
      }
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
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8000)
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

function exportSessionInfo(cwd, sessionId) {
  const result = spawnSync(
    'opencode',
    ['session', 'export', '--sanitize', sessionId],
    { cwd, encoding: 'utf8', timeout: 30000 },
  )
  if (result.status !== 0) return null
  try {
    const parsed = JSON.parse(result.stdout)
    return parsed.info ?? null
  } catch {
    return null
  }
}

function normalizeBaseColor(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length >= 3) {
    const channels = value.slice(0, 3).map((entry) => Math.max(0, Math.min(255, Math.round(entry))))
    return channels.length === 3 ? `#${channels.map((entry) => entry.toString(16).padStart(2, '0')).join('')}` : null
  }
  if (typeof value === 'object') {
    const r = value.r ?? value.red
    const g = value.g ?? value.green
    const b = value.b ?? value.blue
    if ([r, g, b].every((entry) => typeof entry === 'number')) {
      return `#${[r, g, b]
        .map((entry) => Math.max(0, Math.min(255, Math.round(entry))).toString(16).padStart(2, '0'))
        .join('')}`
    }
  }
  return null
}

function boundsSize(bounds) {
  if (!bounds || typeof bounds !== 'object') return null
  if (bounds.min && bounds.max) {
    const min = bounds.min
    const max = bounds.max
    if (
      ['x', 'y', 'z'].every(
        (axis) => typeof min[axis] === 'number' && typeof max[axis] === 'number',
      )
    ) {
      return {
        x: Math.abs(max.x - min.x),
        y: Math.abs(max.y - min.y),
        z: Math.abs(max.z - min.z),
      }
    }
  }
  if (bounds.size && ['x', 'y', 'z'].every((axis) => typeof bounds.size[axis] === 'number')) {
    return {
      x: Math.abs(bounds.size.x),
      y: Math.abs(bounds.size.y),
      z: Math.abs(bounds.size.z),
    }
  }
  if (Array.isArray(bounds) && bounds.length === 2) {
    return boundsSize({ min: bounds[0], max: bounds[1] })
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

export async function resetApp({ appPath, appBundleHelper, priorHelper, updatedHelper }) {
  const appBinary = path.join(appPath, 'Contents', 'MacOS', 'lowpoly-modler')
  await killAndWait([
    appBinary,
    appBundleHelper,
    priorHelper,
    updatedHelper,
    'Lowpoly Modler.app/Contents/MacOS/modler-mcp',
  ])
  await sleep(900)
  await clearAppRecoverySnapshot(appPath)
  await sleep(900)
  const launched = spawnSync('open', ['-na', appPath], { encoding: 'utf8' })
  if (launched.status !== 0) {
    throw new Error('could not launch app')
  }
  const deadline = Date.now() + 45000
  let lastError = 'app-not-ready'
  while (Date.now() < deadline) {
    let client = null
    try {
      client = new McpClient(appBundleHelper)
      await client.initialize()
      const summaryResult = await client.modeling.refreshSummary({
        query: { kind: 'summary' },
      })
      if (summaryResult.isError) {
        lastError = summaryResult.errorCode ?? 'summary-error'
      } else {
        const summary = summaryResult.structuredContent ?? {}
        if (
          summary.revision === 0 &&
          summary.projectName === 'Untitled project' &&
          (summary.totals?.partCount ?? 0) === 0 &&
          (summary.totals?.groupCount ?? 0) === 0
        ) {
          client.close()
          await sleep(400)
          return summary
        }
        lastError = 'app-project-not-blank'
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'app-probe-failed'
    } finally {
      client?.close()
    }
    await sleep(500)
  }
  throw new Error(`fresh blank app reset failed: ${lastError}`)
}

async function captureEvaluator({ appBundleHelper, appPath, brief, evidenceDir }) {
  const renderDir = path.join(evidenceDir, 'renders')
  const client = new McpClient(appBundleHelper)
  await client.initialize()
  const evaluatorCallsStart = client.records.length
  const summaryResult = await client.modeling.refreshSummary({
    query: { kind: 'summary' },
  })
  if (summaryResult.isError) fail(`evaluator summary failed: ${summaryResult.errorCode}`)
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
  const partNames = new Map(parts.map((part) => [part.id, part.name ?? part.id]))

  const clipsPage = await queryWithPagination(client, 'inspect_scene', {
    query: { kind: 'clips' },
  })
  const clips = clipsPage.error ? [] : clipsPage.items
  const clipsById = new Map(clips.map((clip) => [clip.clipId, clip]))
  const clipTarget = brief.clipTask.clipId
  const clipRow = clipsById.get(clipTarget) ?? null
  let keyItems = []
  if (clipRow) {
    const keysPage = await queryWithPagination(client, 'inspect_scene', {
      query: { kind: 'keys', clipId: clipTarget },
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
  let keyPosesDiffer = null
  const sampleFrameA = brief.clipTask.sampleFrames[0]
  const sampleFrameB = brief.clipTask.sampleFrames[1]
  const targetKeyItems = keyItems.filter(
    (row) => (row.nodeId ?? row.partId ?? row.targetId) === brief.clipTask.targetPartId,
  )
  const keyA = targetKeyItems.find((row) => row.frame === sampleFrameA)
  const keyB = targetKeyItems.find((row) => row.frame === sampleFrameB)
  if (keyA && keyB) {
    keyPosesDiffer = poseOfKey(keyA) !== poseOfKey(keyB)
  } else if (targetKeyItems.length >= 2) {
    keyPosesDiffer = poseOfKey(targetKeyItems[0]) !== poseOfKey(targetKeyItems[targetKeyItems.length - 1])
  }

  const presentParts = brief.requiredIds.parts.filter((id) => partIds.has(id))
  const missingParts = brief.requiredIds.parts.filter((id) => !partIds.has(id))
  const presentGroups = []
  const missingGroups = []
  const groupParts = new Map()
  for (const groupId of brief.requiredIds.groups) {
    const page = await queryWithPagination(client, 'inspect_scene', {
      query: {
        kind: 'parts',
        groupId,
        includeDescendants: true,
        fields: ['id', 'name', 'bounds'],
      },
    })
    if (page.error) {
      missingGroups.push(groupId)
    } else {
      presentGroups.push(groupId)
      groupParts.set(groupId, page.items)
    }
  }
  const presentClips = brief.requiredIds.clips.filter((id) => clipsById.has(id))
  const missingClips = brief.requiredIds.clips.filter((id) => !clipsById.has(id))

  const requiredIds = {
    presentParts,
    missingParts,
    presentGroups,
    missingGroups,
    presentClips,
    missingClips,
  }

  const paintPartId = brief.paintTask.targetPartId
  let paintFaces = []
  let paintError = null
  if (partIds.has(paintPartId)) {
    const facesPage = await queryWithPagination(client, 'inspect_scene', {
      query: {
        kind: 'faces',
        partId: paintPartId,
        fields: ['id', 'partId', 'baseColor', 'textureId', 'paintable'],
      },
    })
    if (facesPage.error) paintError = facesPage.error
    else paintFaces = facesPage.items
  } else {
    paintError = 'target-part-missing'
  }
  const normalizedFaces = paintFaces.map((face) => ({
    id: face.id,
    partId: face.partId ?? paintPartId,
    baseColor: normalizeBaseColor(face.baseColor),
    textureId: typeof face.textureId === 'string' ? face.textureId : null,
    paintable: face.paintable === true,
  }))
  const mappedFaces = normalizedFaces.filter((face) => face.textureId !== null)
  const paintedFaces = normalizedFaces.filter(
    (face) => face.textureId !== null || face.baseColor !== null || face.paintable,
  )
  let paintStatus = 'unverified'
  let paintReason = paintError
  if (paintError === 'target-part-missing') {
    paintStatus = 'missing'
  } else if (paintError === null && normalizedFaces.length > 0) {
    if (mappedFaces.length > 0 && paintedFaces.length > 0) {
      paintStatus = 'preserved'
      paintReason = null
    } else if (paintedFaces.length > 0) {
      paintStatus = 'partial'
      paintReason = 'panel-painted-without-mapped-marking-face'
    } else {
      paintStatus = 'missing'
      paintReason = 'panel-faces-unpainted'
    }
  } else if (paintError === null) {
    paintStatus = 'unverified'
    paintReason = 'no-face-rows'
  }

  let detail = {
    groupId: brief.proceduralDetailTask.outputGroupId,
    targetPartId: brief.proceduralDetailTask.targetPartId,
    exists: presentGroups.includes(brief.proceduralDetailTask.outputGroupId),
    status: 'missing',
    reason: 'detail-group-missing',
    partCount: 0,
    parts: [],
  }
  if (detail.exists) {
    const detailItems = groupParts.get(detail.groupId) ?? []
    const detailParts = []
    for (const item of detailItems.slice(0, 32)) {
      let size = null
      const inspected = await client.modeling.call('inspect_object', {
        nodeId: item.id,
        baseRevision: revision,
      }, { pinned: true })
      if (!inspected.isError && inspected.structuredContent) {
        const row = inspected.structuredContent
        const extents = row.object?.bounds?.extents
        if (extents) size = boundsSize({ size: extents })
        if (size === null && row.object?.bounds?.world?.extents) {
          size = boundsSize({ size: row.object.bounds.world.extents })
        }
        if (size === null && row.worldSize) size = boundsSize({ size: row.worldSize })
      }
      if (size === null) size = boundsSize(item.bounds)
      if (size === null) size = { x: 0.000001, y: 0.000001, z: 0.000001 }
      detailParts.push({ id: item.id, name: item.name ?? item.id, worldSize: size })
    }
    detail = {
      groupId: detail.groupId,
      targetPartId: detail.targetPartId,
      exists: true,
      status: detailItems.length > 0 ? 'measured' : 'missing',
      reason: detailItems.length > 0 ? null : 'detail-group-empty',
      partCount: detailItems.length,
      parts: detailParts,
    }
  }

  let clipStatus = 'unverified'
  let clipReason = null
  let samplesDiffer = null
  let animationRenders = null
  let sample0Sha = null
  let sample1Sha = null
  if (!clipRow) {
    clipStatus = 'missing'
    clipReason = 'clip-missing'
  } else if (keyItems.length === 0) {
    clipStatus = 'partial'
    clipReason = 'clip-has-no-keys'
  } else {
    const [frameA, frameB] = brief.clipTask.sampleFrames
    const baseRenderArgs = (frame) => {
      const target = brief.viewTargets.find((entry) => entry.id === 'three-quarter')
      return {
        baseRevision: revision,
        view: target.view,
        yawDegrees: target.yawDegrees,
        tiltDegrees: target.tiltDegrees,
        zoom: target.zoom,
        padding: target.padding,
        projection: target.projection,
        width: RENDER_WIDTH,
        height: RENDER_HEIGHT,
        background: RENDER_BACKGROUND,
        clipId: clipTarget,
        frame,
      }
    }
    const animDir = path.join(renderDir, 'animation')
    const first = await captureRender(client, baseRenderArgs(frameA), animDir, `clip-frame-${frameA}.png`)
    const second = await captureRender(client, baseRenderArgs(frameB), animDir, `clip-frame-${frameB}.png`)
    if (first.ref && second.ref) {
      sample0Sha = first.ref.sha256
      sample1Sha = second.ref.sha256
      samplesDiffer = sample0Sha !== sample1Sha
      animationRenders = { sample0: first.ref, sample1: second.ref }
    }
    const targetAnimated = keyTargets.includes(brief.clipTask.targetPartId)
    const loopOk = clipRow.loop === brief.clipTask.expectedLoop
    const endFrameOk = clipRow.endFrame === brief.clipTask.expectedEndFrame
    const motionProven = keyPosesDiffer === true || samplesDiffer === true
    if (targetAnimated && keyPosesDiffer === true && loopOk && endFrameOk) {
      clipStatus = 'preserved'
      clipReason = null
    } else if (targetAnimated && motionProven) {
      clipStatus = 'partial'
      const mismatches = []
      if (!loopOk) mismatches.push('loop')
      if (!endFrameOk) mismatches.push('endFrame')
      if (samplesDiffer === false && keyPosesDiffer !== true) mismatches.push('no-sampled-motion')
      if (samplesDiffer === false && keyPosesDiffer === true) mismatches.push('symmetric-render-sample')
      clipReason = mismatches.join(',') || 'clip-partial'
    } else if (!targetAnimated) {
      clipStatus = 'partial'
      clipReason = 'clip-does-not-target-indicator'
    } else {
      clipStatus = 'partial'
      clipReason = 'clip-keys-show-no-pose-change'
    }
  }
  const clip = {
    clipId: clipTarget,
    status: clipStatus,
    reason: clipReason,
    exists: clipRow !== null,
    loop: typeof clipRow?.loop === 'boolean' ? clipRow.loop : null,
    endFrame: Number.isFinite(clipRow?.endFrame) ? clipRow.endFrame : null,
    fps: Number.isFinite(clipsPage.structured?.fps) ? clipsPage.structured.fps : null,
    trackCount: Number.isFinite(clipRow?.trackCount) ? clipRow.trackCount : null,
    keyCount: keyItems.length,
    targetIds: keyTargets,
    keyPosesDiffer,
    sample0Sha256: sample0Sha,
    sample1Sha256: sample1Sha,
    samplesDiffer,
  }

  const visibilityTargets = [
    ...new Set([
      ...brief.requiredIds.parts.filter((id) => partIds.has(id)),
      ...brief.requiredIds.groups.filter((id) => presentGroups.includes(id)),
    ]),
  ]
  let visibility = { status: 'unavailable', checks: [], reason: 'no-visible-targets' }
  if (visibilityTargets.length > 0) {
    const visibilityChecks = brief.viewTargets.map((target) => ({
      view: target.view,
      targetIds: visibilityTargets,
    }))
    const reviewResult = await client.callTool('review_model', {
      baseRevision: revision,
      visibilityChecks,
    })
    if (reviewResult.isError) {
      visibility = {
        status: 'unavailable',
        checks: [],
        reason: reviewResult.errorCode ?? 'review-model-error',
      }
    } else {
      const checks = []
      const structuredChecks =
        reviewResult.structuredContent?.facts?.visibility?.checks ?? []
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
      const missingTargetIds = [
        ...new Set([
          ...brief.requiredIds.parts,
          ...brief.requiredIds.groups,
        ]),
      ].filter((id) => !visibilityTargets.includes(id))
      for (const target of brief.viewTargets) {
        for (const targetId of missingTargetIds) {
          checks.push({
            view: target.view,
            targetId,
            visiblePixels: null,
            silhouettePixels: null,
            visibilityRatio: null,
            status: 'missing',
            approximate: null,
          })
        }
      }
      visibility = { status: 'measured', checks, reason: null }
    }
  }

  const renders = {}
  for (const target of brief.viewTargets) {
    const render = await captureRender(
      client,
      {
        baseRevision: revision,
        view: target.view,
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

  const evaluatorCalls = client.records
    .slice(evaluatorCallsStart)
    .map((record, index) => ({ seq: index, ...record }))

  client.close()
  return {
    capturedAt: isoNow(),
    revision,
    summary: {
      projectName: summary.projectName ?? 'Untitled project',
      partCount: summary.totals?.partCount ?? null,
      groupCount: summary.totals?.groupCount ?? null,
      faceCount: summary.totals?.faceCount ?? null,
      clipCount: summary.totals?.clipCount ?? null,
      materialCount: summary.totals?.materialCount ?? null,
      paintableFaceCount: summary.totals?.paintableFaceCount ?? null,
    },
    requiredIds,
    visibility,
    paint: {
      targetPartId: paintPartId,
      status: paintStatus,
      reason: paintReason,
      faces: normalizedFaces,
    },
    clip,
    detail,
    renders,
    animationRenders,
    evaluatorCalls,
  }
}

function readPlistInfo(appPath) {
  const plistPath = path.join(appPath, 'Contents', 'Info.plist')
  const plist = spawnSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
    encoding: 'utf8',
  })
  if (plist.status !== 0) return {}
  try {
    return JSON.parse(plist.stdout)
  } catch {
    return {}
  }
}

function collectFilesNamed(root, targetName, depth = 0, acc = []) {
  if (depth > 12) return acc
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return acc
  }
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name)
    if (entry.isDirectory()) {
      collectFilesNamed(fullPath, targetName, depth + 1, acc)
    } else if (entry.isFile() && entry.name === targetName) {
      acc.push(fullPath)
    }
  }
  return acc
}

async function clearAppRecoverySnapshot(appPath) {
  const info = readPlistInfo(appPath)
  const bundleId = info.CFBundleIdentifier
  if (typeof bundleId !== 'string' || bundleId.length === 0) {
    console.error(`[capture] recovery clear skipped: no bundle id`)
    return
  }
  const webkitRoot = path.join(
    os.homedir(),
    'Library',
    'WebKit',
    bundleId,
    'WebsiteData',
    'Default',
  )
  const dbPaths = collectFilesNamed(webkitRoot, 'localstorage.sqlite3')
  if (dbPaths.length === 0) console.error(`[capture] recovery clear found no localStorage db`)
  for (let attempt = 0; attempt < 12; attempt += 1) {
    let remaining = 0
    for (const dbPath of dbPaths) {
      const result = spawnSync('sqlite3', [
        dbPath,
        "DELETE FROM ItemTable WHERE key='lowpoly-modler:unsaved-recovery:v1';",
      ], { encoding: 'utf8' })
      const check = spawnSync('sqlite3', [
        dbPath,
        "SELECT count(*) FROM ItemTable WHERE key='lowpoly-modler:unsaved-recovery:v1';",
      ], { encoding: 'utf8' })
      const count = Number.parseInt((check.stdout ?? '0').trim(), 10)
      if (result.status !== 0 || !Number.isFinite(count) || count > 0) {
        if (attempt === 11) {
          console.error(
            `[capture] recovery delete failed status=${result.status} stderr=${String(result.stderr).slice(0, 120)} count=${check.stdout}`,
          )
        }
        remaining += 1
      }
    }
    if (remaining === 0) return
    await sleep(250)
  }
}

async function readEditorIdentity(appPath) {
  const appBinary = path.join(appPath, 'Contents', 'MacOS', 'lowpoly-modler')
  const appBinarySha256 = sha256Buffer(await readFile(appBinary))
  const info = readPlistInfo(appPath)
  let gitHead = null
  const git = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (git.status === 0 && /^[0-9a-f]{40}$/.test(git.stdout.trim())) {
    gitHead = git.stdout.trim()
  }
  return {
    appBinarySha256,
    appVersion: String(info.CFBundleShortVersionString ?? info.CFBundleVersion ?? 'unknown'),
    bundleVersion: String(info.CFBundleVersion ?? '0'),
    bundleIdentifier: String(info.CFBundleIdentifier ?? 'unknown'),
    gitHead,
  }
}

function readHostIdentity() {
  let opencodeVersion = 'unknown'
  const version = spawnSync('opencode', ['--version'], { encoding: 'utf8' })
  if (version.status === 0) {
    const match = /(\d+\.\d+\.\d+)/.exec(version.stdout)
    if (match) opencodeVersion = match[1]
  }
  let osVersion = null
  const sw = spawnSync('sw_vers', ['-productVersion'], { encoding: 'utf8' })
  if (sw.status === 0) osVersion = sw.stdout.trim() || null
  return {
    name: 'opencode',
    version: opencodeVersion,
    runtime: 'opencode-cli',
    runtimeVersion: opencodeVersion,
    platform: process.platform,
    architecture: process.arch,
    osVersion,
  }
}

function helperFromProbe(probe) {
  if (!probe.ok || probe.compatible !== true) {
    throw new Error(`helper probe failed: ${probe.label}`)
  }
  return {
    buildId: probe.helperBuildIdentity.buildId,
    catalogFingerprint: probe.helperBuildIdentity.catalogFingerprint,
    profile: probe.helperBuildIdentity.profile,
    catalogProfile: probe.helperBuildIdentity.catalogProfile,
    serverName: probe.serverName,
    serverVersion: probe.serverVersion,
    protocolVersion: probe.protocolVersion,
    toolCount: probe.toolCount,
    toolsListWireBytes: probe.toolsListWireBytes,
    binarySha256: probe.binarySha256,
    probeStatus: probe.status,
  }
}

async function runTrial({
  arm,
  replicate,
  brief,
  helperPath,
  appPath,
  appBundleHelper,
  editor,
  host,
  runsRoot,
  priorHelper,
  updatedHelper,
}) {
  const armId = arm.armId
  const runId = `${armId}-r${replicate}`
  const runDir = path.join(runsRoot, runId)
  await mkdir(runDir, { recursive: true })
  const scratchDir = path.join(
    process.env.LOWPOLY_BENCH_TEMP_DIR ??
      path.join(os.tmpdir(), 'opencode', 'lowpoly-modler-2uz.11'),
    `session-${runId}-${Date.now()}`,
  )
  await mkdir(scratchDir, { recursive: true })
  const opencodeConfig = {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        lowpoly_modler: {
          type: 'local',
          command: [path.resolve(helperPath), '--profile', HELPER_PROFILE],
          codemode: false,
        },
      },
    },
  }
  writeFileSync(
    path.join(scratchDir, 'opencode.json'),
    `${JSON.stringify(opencodeConfig, null, 2)}\n`,
    'utf8',
  )

  console.error(`[capture] arm=${armId} replicate=${replicate} probing helper`)
  const probe = await probeHelperIdentity({
    helper: path.resolve(helperPath),
    helperArgs: ['--profile', HELPER_PROFILE],
    label: armId,
    targetCatalogProfile: 'compact',
    expectedCatalogFingerprint: arm.expectedHelper.catalogFingerprint,
  })
  const helper = helperFromProbe(probe)

  console.error(`[capture] arm=${armId} replicate=${replicate} resetting fresh blank app`)
  await resetApp({
    appPath,
    appBundleHelper,
    priorHelper,
    updatedHelper,
  })

  const budgetDeadline = Date.now() + brief.budget.maxWallMs
  const sessionStartMs = Date.now()
  const turnResults = []
  const allCalls = []
  const otherToolCalls = []
  let failedMap = new Map()
  let seq = 0
  let otherSeq = 0
  let sessionId = null
  let status = 'completed'
  let sessionTitle = `DeepSeek compact build ${armId} replicate ${replicate}`

  for (const turn of brief.turns) {
    const rawLogPath = path.join(runDir, `turn-${turn.turn}.jsonl`)
    const stderrPath = path.join(runDir, `turn-${turn.turn}.stderr.log`)
    console.error(`[capture] arm=${armId} replicate=${replicate} turn=${turn.turn}`)
    const result = await runOpencodeTurn({
      cwd: scratchDir,
      modelRequested: brief.model.requested,
      prompt: turn.prompt,
      title: turn.turn === 1 ? sessionTitle : null,
      sessionId: turn.turn === 2 ? sessionId : null,
      rawLogPath,
      stderrPath,
      deadlineMs: budgetDeadline,
      maxCalls: brief.budget.maxCalls,
      priorCallCount: seq,
    })
    const rawText = readJsonlSafe(rawLogPath)
    const events = parseOpencodeLines(rawText)
    const extracted = extractToolCalls(events, {
      turn: turn.turn,
      sessionStartMs,
      startSeq: seq,
      failedMap,
    })
    allCalls.push(...extracted.calls)
    for (const other of extracted.otherToolCalls) {
      otherToolCalls.push({ ...other, seq: otherSeq })
      otherSeq += 1
    }
    seq = extracted.nextSeq
    if (sessionId === null && extracted.sessionId) sessionId = extracted.sessionId
    if (turn.turn === 1 && result.killedReason) {
      status = result.killedReason
    } else if (turn.turn === 2 && result.killedReason) {
      status = result.killedReason
    } else if (result.error || (result.exitCode !== null && result.exitCode !== 0)) {
      status = 'failed'
    }
    turnResults.push({
      turn: turn.turn,
      kind: turn.kind,
      promptSha256: turn.promptSha256,
      startedAt: result.startedAt,
      endedAt: result.endedAt,
      finalText: extracted.lastText.slice(0, 4000),
      callCount: extracted.calls.length,
      error: result.error ?? (result.killedReason ? result.killedReason : null),
    })
    if (turn.turn === 1 && sessionId === null) {
      status = 'failed'
      break
    }
    if (status !== 'completed') break
  }

  const events = [
    ...parseOpencodeLines(readJsonlSafe(path.join(runDir, 'turn-1.jsonl'))),
    ...parseOpencodeLines(readJsonlSafe(path.join(runDir, 'turn-2.jsonl'))),
  ]
  let usage = usageFromEvents(events)
  let exportInfo = null
  if (sessionId) {
    exportInfo = exportSessionInfo(scratchDir, sessionId)
    if (exportInfo?.tokens) usage = usageFromExport(exportInfo, usage)
    if (
      exportInfo?.model &&
      (exportInfo.model.id !== brief.model.id ||
        exportInfo.model.providerID !== brief.model.provider ||
        (exportInfo.model.variant && exportInfo.model.variant !== brief.model.variant))
    ) {
      throw new Error('captured session model mismatch')
    }
  }

  console.error(`[capture] arm=${armId} replicate=${replicate} capturing evaluator evidence`)
  await killAndWait([
    path.resolve(helperPath),
    appBundleHelper,
    'Lowpoly Modler.app/Contents/MacOS/modler-mcp',
  ])
  const evaluator = await captureEvaluator({
    appBundleHelper,
    appPath,
    brief,
    evidenceDir: runDir,
  })
  const finalTurn = turnResults[turnResults.length - 1]
  const revisionMatches = [...(finalTurn?.finalText ?? '').matchAll(/revision\s*[:=]?\s*(\d+)/gi)]
  const reportedFinalRevision =
    revisionMatches.length > 0
      ? Number(revisionMatches[revisionMatches.length - 1][1])
      : null

  return {
    armId,
    runId,
    replicate,
    helper,
    model: {
      id: brief.model.id,
      provider: brief.model.provider,
      variant: brief.model.variant,
      requested: brief.model.requested,
      version: null,
    },
    host,
    editor,
    session: {
      id: sessionId ?? 'missing-session',
      agent: 'build',
      title: sessionTitle,
      startedAt: turnResults[0]?.startedAt ?? isoNow(),
      endedAt: turnResults[turnResults.length - 1]?.endedAt ?? isoNow(),
      outcome: exportInfo?.outcome ?? null,
      status,
    },
    turns: turnResults,
    calls: allCalls,
    otherToolCalls,
    correctionRequests: 1,
    usage,
    evaluator,
    reportedFinalRevision,
  }
}

async function runBlindedScoring({ rawRuns, brief, evidenceRoot }) {
  const stamp = Date.now()
  const blindDir = path.join(evidenceRoot, 'blind', String(stamp))
  mkdirSync(blindDir, { recursive: true })
  const rubricPath = path.join(blindDir, 'blind-rubric.json')
  writeFileSync(
    rubricPath,
    `${JSON.stringify({ schemaVersion: 1, ...brief.blindedRubric }, null, 2)}\n`,
    'utf8',
  )
  const mapping = {}
  const ordered = [...rawRuns].sort(() => 0.5 - Math.random())
  for (const run of ordered) {
    const unitId = `unit-${randomBytes(6).toString('hex')}`
    mapping[run.runId] = unitId
    const unitDir = path.join(blindDir, unitId)
    mkdirSync(unitDir, { recursive: true })
    const renderRoot = path.join(evidenceRoot, 'runs', run.runId, 'renders')
    for (const target of brief.viewTargets) {
      const source = path.join(renderRoot, `${target.id}.png`)
      if (existsSync(source)) {
        await copyFile(source, path.join(unitDir, `${target.id}.png`))
      }
    }
  }
  const scoresPath = path.join(blindDir, 'scores.json')
  const scorer = spawnSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts', 'benchmark', 'deepseek-compact-blinded.mjs'),
      '--blind-dir',
      blindDir,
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
        status: 'unavailable',
        reason: 'blinded-scorer-failed',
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
  const orderDigest = sha256Text(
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
        id: brief.blindedRubric.id,
        criteria: brief.blindedRubric.criteria.map((criterion) => criterion.id),
        requiredViews: [...brief.blindedRubric.requiredViews],
      },
      units: scores.units,
    },
  }
}

export async function runCapture(argv, io = { stdout: process.stdout }) {
  const options = parseArgs(argv)
  if (options.help) {
    io.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (!options.app || !options.priorHelper || !options.updatedHelper) {
    throw new Error('--app, --prior-helper and --updated-helper are required')
  }
  const appPath = path.resolve(options.app)
  const appBundleHelper = path.join(appPath, 'Contents', 'MacOS', 'modler-mcp')
  const priorHelper = path.resolve(options.priorHelper)
  const updatedHelper = path.resolve(options.updatedHelper)
  const brief = loadBrief(path.resolve(options.brief))
  const evidenceRoot = path.resolve(options.evidenceDir)
  const runsRoot = path.join(evidenceRoot, 'runs')
  await mkdir(runsRoot, { recursive: true })
  const host = readHostIdentity()
  const editor = await readEditorIdentity(appPath)
  const helperByArm = {
    'prior-compact': priorHelper,
    'updated-compact': updatedHelper,
  }

  const rawRuns = []
  for (const armId of options.arms) {
    const arm = brief.arms.find((entry) => entry.armId === armId)
    if (!arm) throw new Error('unknown arm')
    for (let replicate = 1; replicate <= options.repeats; replicate += 1) {
      const run = await runTrial({
        arm,
        replicate,
        brief,
        helperPath: helperByArm[armId],
        appPath,
        appBundleHelper,
        editor,
        host,
        runsRoot,
        priorHelper,
        updatedHelper,
      })
      writeFileSync(
        path.join(runsRoot, run.runId, 'run.json'),
        `${JSON.stringify(run, null, 2)}\n`,
        'utf8',
      )
      rawRuns.push(run)
    }
  }

  const { mapping, blindedEvaluation } = await runBlindedScoring({
    rawRuns,
    brief,
    evidenceRoot,
  })
  for (const run of rawRuns) {
    run.blindedUnitId = mapping[run.runId] ?? null
  }

  const document = {
    schemaVersion: 1,
    kind: BUILD_BENCHMARK_KINDS.modelRun,
    synthetic: false,
    id: `deepseek-compact-live-${new Date().toISOString().slice(0, 10)}`,
    capturedAt: isoNow(),
    brief: {
      id: brief.id,
      promptHashes: brief.turns.map((turn) => turn.promptSha256),
    },
    capture: {
      method: 'live-opencode-session',
      sessionIds: rawRuns.map((run) => run.session.id),
    },
    environment: {
      host,
      editor,
      model: {
        id: brief.model.id,
        provider: brief.model.provider,
        variant: brief.model.variant,
        requested: brief.model.requested,
        version: null,
      },
    },
    runs: rawRuns,
    blindedEvaluation,
    missingTelemetry: [
      'vision-reviewer:unavailable:no-separate-vision-capable-reviewer-configured',
    ],
  }
  writeFileSync(
    path.join(evidenceRoot, 'captured-document.json'),
    `${JSON.stringify(document, null, 2)}\n`,
    'utf8',
  )
  if (options.arms.length !== brief.arms.length) {
    io.stdout.write('captured partial arm set; report not built\n')
    return 0
  }
  const report = buildReport(document, { briefDoc: brief })
  validateReport(report, brief)
  mkdirSync(path.dirname(path.resolve(options.reportOut)), { recursive: true })
  await writeFile(
    path.resolve(options.reportOut),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  )
  io.stdout.write(`${formatReport(report)}\n`)
  return 0
}

async function main() {
  try {
    process.exitCode = await runCapture(process.argv.slice(2))
  } catch (error) {
    console.error(
      `error: ${error instanceof Error ? error.message : 'capture failed'}`,
    )
    process.exitCode = 1
  }
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) main()
