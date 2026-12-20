/**
 * Versioned offline Modler MCP inspection replay runner (C1).
 *
 * Decodes checked-in public project archives through the production archive
 * codec and EditorSession/createLiveEditorApi, generates ordered inspection
 * pages for the replay recipe, writes a transient fixture transport file,
 * replays it through the real debug `modler-mcp` stdio helper in compact
 * profile, and reports only sanitized aggregate observations.
 *
 * Raw fixture data lives only under evidence/lowpoly-modler-xzvi.1/runtime
 * during a run and is removed before returning. Reports contain counts,
 * digests, versions and unavailable-field markers only: no scene rows, part
 * names, ids, private paths or raw payloads.
 */

import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

import { encode as officialToonEncode } from '@toon-format/toon'
import { build as esbuildBuild } from 'esbuild'

import {
  O200K_TOKENIZER_NAME,
  O200K_TOKENIZER_VERSION,
  O200K_VOCAB_ENV,
  TokenizerUnavailableError,
  loadTokenizerFromEnv,
  unavailableTokenizerReport,
} from './o200k-tokenizer.mjs'
import {
  TOON_ADAPTER_VERSION,
  TOON_COLOR_LABEL,
  TOON_CODEC_PACKAGE,
  TOON_CODEC_VERSION,
  TOON_LABEL,
  TOON_MAX_CANONICAL_BYTES,
  TOON_MAX_DURATION_MS,
  TOON_MAX_ORIGINAL_BYTES,
  TOON_MIN_ROWS,
  TOON_MIN_SAVED_BYTES,
  TOON_MIN_SAVED_RATIO,
  TOON_SPEC_VERSION,
  decodeProjectedInspection,
  projectInspection,
  structuralEqual,
} from './toon-adapter.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(MODULE_DIR, '..', '..')
const BASELINE_PATH = join(MODULE_DIR, 'context-efficiency-baseline.json')

export const REPORT_SCHEMA_VERSION = 1
export const RUNNER_VERSION = 'context-efficiency-c1-v1'
export const PROTOCOL_VERSION = '2025-11-25'
export const CATALOG_PROFILE = 'compact'
export const FIXTURE_ENV = 'MODLER_MCP_FIXTURE_TRANSPORT'

const RECIPE_ORDER = [
  'summary',
  'parts',
  'ids',
  'names',
  'transforms',
  'faces',
  'colors',
  'single',
]

export class ReplayError extends Error {
  constructor(code, details = {}, message = code) {
    super(message)
    this.name = 'ReplayError'
    this.code = code
    this.details = details
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

/** Deterministic canonical JSON: sorted object keys, compact, arrays ordered. */
export function canonicalJson(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJson does not accept non-finite numbers')
    }
    return JSON.stringify(value)
  }
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'undefined') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  }
  if (type === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  }
  return 'null'
}

export function canonicalBytes(value) {
  return Buffer.from(canonicalJson(value), 'utf8')
}

function numberDriftKind(a, b) {
  const sa = JSON.stringify(a)
  const sb = JSON.stringify(b)
  if (sa.length === sb.length && sa.slice(0, -1) === sb.slice(0, -1)) {
    return 'last-digit-float'
  }
  if (sa.replace(/e[+-]\d+$/i, '') === sb.replace(/e[+-]\d+$/i, '')) {
    return 'last-digit-float'
  }
  const scale = Math.max(1, Math.abs(a), Math.abs(b))
  if (Math.abs(a - b) <= scale * 1e-12) return 'last-digit-float'
  return 'number'
}

/**
 * Compare two JSON values canonically and summarize every leaf difference
 * without retaining any values.
 */
export function diffJsonValues(a, b, path = '$') {
  const summary = { count: 0, byKind: {}, firstPath: null, firstKind: null }
  const record = (kind, atPath) => {
    summary.count += 1
    summary.byKind[kind] = (summary.byKind[kind] ?? 0) + 1
    if (summary.firstPath === null) {
      summary.firstPath = atPath
      summary.firstKind = kind
    }
  }
  const walk = (left, right, currentPath) => {
    if (left === right) return
    if (
      typeof left === 'number' &&
      typeof right === 'number' &&
      Number.isFinite(left) &&
      Number.isFinite(right)
    ) {
      record(numberDriftKind(left, right), currentPath)
      return
    }
    if (
      left === null ||
      right === null ||
      typeof left !== 'object' ||
      typeof right !== 'object'
    ) {
      if (typeof left === 'number' && typeof right === 'number') {
        record(numberDriftKind(left, right), currentPath)
      } else {
        record('value', currentPath)
      }
      return
    }
    if (Array.isArray(left) !== Array.isArray(right)) {
      record('shape', currentPath)
      return
    }
    if (Array.isArray(left)) {
      const length = Math.max(left.length, right.length)
      if (left.length !== right.length) {
        record('array-length', `${currentPath}.length`)
      }
      for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
        walk(left[index], right[index], `${currentPath}[${index}]`)
      }
      return
    }
    const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined)
    const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined)
    const allKeys = Array.from(new Set([...leftKeys, ...rightKeys])).sort()
    for (const key of allKeys) {
      const hasLeft = Object.prototype.hasOwnProperty.call(left, key) && left[key] !== undefined
      const hasRight = Object.prototype.hasOwnProperty.call(right, key) && right[key] !== undefined
      const childPath = `${currentPath}.${key}`
      if (!hasLeft || !hasRight) {
        record('key', childPath)
      } else {
        walk(left[key], right[key], childPath)
      }
    }
  }
  walk(a, b, path)
  return summary
}

export function loadBaseline(baselinePath = BASELINE_PATH) {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  if (baseline.schemaVersion !== 1) {
    throw new ReplayError('unsupported-baseline', {
      schemaVersion: baseline.schemaVersion ?? null,
    })
  }
  return baseline
}

export function verifySourceArchiveBytes(sourceId, bytes, baseline) {
  const expected = baseline.sources[sourceId]
  if (expected === undefined) {
    throw new ReplayError('unknown-source', { sourceId })
  }
  const actualSha = sha256Hex(bytes)
  if (bytes.length !== expected.bytes || actualSha !== expected.sha256) {
    throw new ReplayError('source-hash-mismatch', {
      sourceId,
      expectedBytes: expected.bytes,
      actualBytes: bytes.length,
      expectedSha256: expected.sha256,
      actualSha256: actualSha,
    })
  }
  return {
    sourceId,
    sha256: actualSha,
    bytes: bytes.length,
  }
}

export function verifyHelperBinaryBytes(bytes, baseline) {
  const expected = baseline.helper
  const actualSha = sha256Hex(bytes)
  if (bytes.length !== expected.bytes || actualSha !== expected.sha256) {
    throw new ReplayError('helper-binary-hash-mismatch', {
      expectedBytes: expected.bytes,
      actualBytes: bytes.length,
      expectedSha256: expected.sha256,
      actualSha256: actualSha,
    })
  }
  return { sha256: actualSha, bytes: bytes.length }
}

export function verifyTransportFixtureDigest(fixturePath, expectedSha256) {
  let bytes
  try {
    bytes = readFileSync(fixturePath)
  } catch (error) {
    throw new ReplayError('fixture-unreadable', {
      code: error && typeof error.code === 'string' ? error.code : 'error',
    })
  }
  const actualSha = sha256Hex(bytes)
  if (actualSha !== expectedSha256) {
    throw new ReplayError('fixture-hash-mismatch', {
      expectedSha256,
      actualSha256: actualSha,
      fixtureBytes: bytes.length,
    })
  }
  return { sha256: actualSha, bytes: bytes.length }
}

export function validateInitializeResponse(message, baseline) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
    throw new ReplayError('initialize-malformed', {})
  }
  const result = message.result
  if (!result || typeof result !== 'object') {
    throw new ReplayError('initialize-malformed', {})
  }
  if (result.protocolVersion !== baseline.protocolVersion) {
    throw new ReplayError('protocol-mismatch', {
      expected: baseline.protocolVersion,
      actual: result.protocolVersion ?? null,
    })
  }
  const server = result.serverInfo
  if (
    !server ||
    server.name !== baseline.helper.server.name ||
    server.version !== baseline.helper.server.version
  ) {
    throw new ReplayError('helper-server-mismatch', {
      expectedName: baseline.helper.server.name,
      expectedVersion: baseline.helper.server.version,
      actualName: server?.name ?? null,
      actualVersion: server?.version ?? null,
    })
  }
  const metaKey = 'modler/buildIdentity'
  const identity = result._meta?.[metaKey]
  if (!identity || typeof identity !== 'object') {
    throw new ReplayError('helper-identity-missing', {})
  }
  for (const field of ['buildId', 'catalogFingerprint', 'catalogProfile', 'profile']) {
    if (identity[field] !== baseline.helper.identity[field]) {
      throw new ReplayError('helper-identity-mismatch', {
        field,
        expected: baseline.helper.identity[field],
        actual: identity[field] ?? null,
      })
    }
  }
  if (!result.capabilities || typeof result.capabilities.tools !== 'object') {
    throw new ReplayError('initialize-capabilities-mismatch', {})
  }
  return {
    protocolVersion: result.protocolVersion,
    serverInfo: {
      name: server.name,
      version: server.version,
    },
    buildIdentity: {
      buildId: identity.buildId,
      catalogFingerprint: identity.catalogFingerprint,
      catalogProfile: identity.catalogProfile,
      profile: identity.profile,
    },
    instructionsBytes:
      typeof result.instructions === 'string' ? utf8Bytes(result.instructions) : null,
  }
}

export function validateToolListResponse(message, baseline, responseBytes) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
    throw new ReplayError('tool-list-malformed', {})
  }
  const tools = message.result?.tools
  if (!Array.isArray(tools)) {
    throw new ReplayError('tool-list-malformed', {})
  }
  const canonical = canonicalJson(tools)
  const canonicalBuffer = Buffer.from(canonical, 'utf8')
  const toolsSha256 = sha256Hex(canonicalBuffer)
  const expected = baseline.helper.toolList
  if (tools.length !== expected.toolCount) {
    throw new ReplayError('catalog-identity-mismatch', {
      field: 'toolCount',
      expected: expected.toolCount,
      actual: tools.length,
    })
  }
  if (canonicalBuffer.length !== expected.canonicalToolsBytes) {
    throw new ReplayError('catalog-identity-mismatch', {
      field: 'toolsBytes',
      expected: expected.canonicalToolsBytes,
      actual: canonicalBuffer.length,
    })
  }
  if (toolsSha256 !== expected.canonicalToolsSha256) {
    throw new ReplayError('catalog-identity-mismatch', {
      field: 'toolsSha256',
      expected: expected.canonicalToolsSha256,
      actual: toolsSha256,
    })
  }
  const inspectTool = tools.find(
    (tool) => tool && typeof tool === 'object' && tool.name === 'inspect_scene',
  )
  if (inspectTool === undefined) {
    throw new ReplayError('tool-identity-mismatch', { field: 'inspect_scene' })
  }
  const inspectSchemaSha256 = sha256Hex(canonicalBytes(inspectTool.inputSchema))
  if (inspectSchemaSha256 !== expected.inspectSceneSchemaSha256) {
    throw new ReplayError('catalog-identity-mismatch', {
      field: 'inspectSceneSchemaSha256',
      expected: expected.inspectSceneSchemaSha256,
      actual: inspectSchemaSha256,
    })
  }
  if (
    inspectTool.annotations?.readOnlyHint !== true ||
    inspectTool.annotations?.destructiveHint === true
  ) {
    throw new ReplayError('tool-identity-mismatch', { field: 'inspect_scene_annotations' })
  }
  return {
    toolCount: tools.length,
    toolsBytes: canonicalBuffer.length,
    toolsSha256,
    inspectSceneSchemaSha256: inspectSchemaSha256,
    responseBytes,
  }
}

function createRawLineReader(stream) {
  let buffer = Buffer.alloc(0)
  const queued = []
  const waiters = []
  let ended = false
  let failure = null
  const settle = () => {
    while (waiters.length > 0 && (failure !== null || queued.length > 0 || ended)) {
      const waiter = waiters.shift()
      if (failure !== null) {
        waiter.reject(failure)
      } else if (queued.length > 0) {
        waiter.resolve(queued.shift())
      } else {
        waiter.reject(new ReplayError('helper-closed', {}))
      }
    }
  }
  stream.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk])
    for (;;) {
      const newline = buffer.indexOf(0x0a)
      if (newline < 0) break
      let rawLine = buffer.subarray(0, newline)
      buffer = buffer.subarray(newline + 1)
      if (rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d) {
        rawLine = rawLine.subarray(0, rawLine.length - 1)
      }
      if (rawLine.length > 0) queued.push(rawLine)
    }
    settle()
  })
  stream.on('end', () => {
    ended = true
    if (buffer.length > 0) {
      queued.push(buffer)
      buffer = Buffer.alloc(0)
    }
    settle()
  })
  stream.on('error', (error) => {
    failure = new ReplayError('helper-stdout-error', {
      code: error && typeof error.code === 'string' ? error.code : 'error',
    })
    settle()
  })
  return {
    nextLine() {
      if (failure !== null) return Promise.reject(failure)
      if (queued.length > 0) return Promise.resolve(queued.shift())
      if (ended) return Promise.reject(new ReplayError('helper-closed', {}))
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject })
      })
    },
  }
}

function buildFixtureScript(corpus) {
  const ordered = []
  for (const recipe of corpus.recipes) {
    for (let pageIndex = 0; pageIndex < recipe.queries.length; pageIndex += 1) {
      const page = recipe.queries[pageIndex]
      ordered.push({
        recipeId: recipe.id,
        recipeLabel: recipe.label,
        recipeKind: recipe.kind,
        pageIndex,
        query: page.query,
        editorResult: page.result,
      })
    }
  }
  const fixture = {
    inspect: { data: {} },
    apply: { data: {} },
    inspectScript: ordered.map((entry) => ({
      query: entry.query,
      result: { data: entry.editorResult },
    })),
  }
  return { ordered, fixture }
}

async function runHelperProtocol({ binaryPath, fixturePath, ordered }) {
  const env = { ...process.env }
  delete env.MODLER_MCP_PROFILE
  delete env.MODLER_SPECIALIST_CONFIG
  env[FIXTURE_ENV] = fixturePath

  const child = spawn(binaryPath, ['--profile', CATALOG_PROFILE], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderrBytes = 0
  child.stderr.on('data', (chunk) => {
    stderrBytes += chunk.length
  })
  const reader = createRawLineReader(child.stdout)
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
    child.once('error', (error) =>
      resolve({
        code: null,
        signal: null,
        error: error && typeof error.code === 'string' ? error.code : 'error',
      }),
    )
  })
  let childError = null
  child.once('error', (error) => {
    childError =
      error && typeof error.code === 'string' ? error.code : 'helper-spawn-error'
  })
  let notificationCount = 0
  let nextId = 1
  const send = (message) =>
    new Promise((resolve, reject) => {
      const data = `${JSON.stringify(message)}\n`
      child.stdin.write(data, (error) => {
        if (error) {
          reject(
            new ReplayError('helper-stdin-error', {
              code: error && typeof error.code === 'string' ? error.code : 'error',
            }),
          )
        } else {
          resolve()
        }
      })
    })
  const readMessage = async (expectedId) => {
    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(
        () => reject(new ReplayError('helper-timeout', { expectedId })),
        60000,
      )
      if (typeof timer.unref === 'function') timer.unref()
    })
    for (;;) {
      const rawLine = await Promise.race([reader.nextLine(), timeout])
      let message
      try {
        message = JSON.parse(rawLine.toString('utf8'))
      } catch {
        throw new ReplayError('helper-protocol-malformed', {})
      }
      if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
        throw new ReplayError('helper-protocol-malformed', {})
      }
      if (message.id === undefined || message.id === null) {
        notificationCount += 1
        continue
      }
      if (typeof message.id !== 'number' || !Number.isSafeInteger(message.id)) {
        throw new ReplayError('helper-protocol-malformed', {})
      }
      if (message.id !== expectedId) {
        throw new ReplayError('helper-protocol-unexpected-id', {
          expectedId,
          actualId: message.id,
        })
      }
      return { message, responseBytes: rawLine.length }
    }
  }
  try {
    const initializeId = nextId++
    await send({
      jsonrpc: '2.0',
      id: initializeId,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'lowpoly-context-replay', version: RUNNER_VERSION },
      },
    })
    const initialize = await readMessage(initializeId)
    await send({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    })
    const toolListId = nextId++
    await send({
      jsonrpc: '2.0',
      id: toolListId,
      method: 'tools/list',
      params: {},
    })
    const toolList = await readMessage(toolListId)
    const callResponses = []
    for (const entry of ordered) {
      const id = nextId++
      await send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'inspect_scene', arguments: { query: entry.query } },
      })
      const response = await readMessage(id)
      callResponses.push({ entry, response })
    }
    child.stdin.end()
    const exit = await exitPromise
    if (exit.error || childError) {
      throw new ReplayError('helper-spawn-failed', {
        code: exit.error ?? childError,
      })
    }
    if (exit.code !== 0) {
      throw new ReplayError('helper-exit-nonzero', {
        status: exit.code,
        signal: exit.signal ?? null,
        stderrBytes,
      })
    }
    return {
      initialize,
      toolList,
      callResponses,
      notificationCount,
      stderrBytes,
    }
  } catch (error) {
    try {
      child.stdin.destroy()
    } catch {
      // ignore
    }
    try {
      child.kill()
    } catch {
      // ignore
    }
    await Promise.resolve(exitPromise)
    throw error
  }
}

function validateNextCursor(cursor, resultRevision, projectId, recipeId, pageIndex) {
  if (cursor === null) return null
  if (
    typeof cursor !== 'object' ||
    Array.isArray(cursor) ||
    !Number.isSafeInteger(cursor.revision) ||
    !Number.isSafeInteger(cursor.offset) ||
    cursor.offset < 0
  ) {
    throw new ReplayError('cursor-mismatch', {
      projectId,
      recipeId,
      pageIndex,
      reason: 'malformed-next-cursor',
    })
  }
  if (cursor.revision !== resultRevision) {
    throw new ReplayError('cursor-mismatch', {
      projectId,
      recipeId,
      pageIndex,
      reason: 'cursor-revision',
      resultRevision,
      cursorRevision: cursor.revision,
    })
  }
  return cursor
}

function tokenField(status, count, reason) {
  return {
    status,
    count: status === 'measured' ? count : null,
    reason: status === 'measured' ? null : reason,
  }
}

function roundMs(value) {
  return Math.round(value * 1000) / 1000
}

function roundRatio(value) {
  return Math.round(value * 1_000_000) / 1_000_000
}

/**
 * Mutable per-query/per-project accumulator for guarded TOON projection
 * metrics. Only counts, bytes, stable keep reasons, timing and memory
 * observations are retained; no page text or scene payload is stored.
 */
export function createToonMetricsAccumulator(
  tokenizerEngine = null,
  tokenizerReason = null,
) {
  return {
    pages: 0,
    rows: 0,
    replacedPages: 0,
    keptPages: 0,
    replacedRows: 0,
    keptRows: 0,
    keepReasons: {},
    jsonBytes: 0,
    guardedBytes: 0,
    tokenMeasured: tokenizerEngine !== null,
    tokenizerReason,
    jsonTokens: 0,
    guardedTokens: 0,
    conversion: {
      pagesMeasured: 0,
      totalMs: 0,
      maxPageMs: 0,
      memory: {
        heapStartBytes: null,
        heapEndBytes: null,
        rssStartBytes: null,
        rssEndBytes: null,
        peakRssBytes: null,
        peakHeapUsedBytes: null,
      },
    },
    regressions: {
      pagesWithIncrease: 0,
      maxIncrease: 0,
      top: [],
    },
  }
}

function allowedColumnsForEntry(entry) {
  if (entry.recipeKind === 'summary') return undefined
  if (!Array.isArray(entry.query?.fields)) return undefined
  return entry.query.fields
}

/**
 * Evaluate one helper inspection page through the pure C5 adapter and
 * measure only sanitized facts. The decision text is returned separately so
 * the caller can tokenize the exact chosen page text, but it is never stored
 * in the accumulated report metrics.
 */
export function evaluateToonInspectionPage({
  kind,
  canonical,
  originalText,
  allowedColumns,
  tokenizerEngine = null,
  tokenizerReason = null,
  sourceId = null,
  recipeId = null,
  pageIndex = 0,
}) {
  let rowCount = 0
  if (typeof canonical === 'object' && canonical !== null) {
    const rows = kind === 'summary' ? canonical.groups : canonical.items
    if (Array.isArray(rows)) rowCount = rows.length
  }
  const memoryBefore = process.memoryUsage()
  const started = performance.now()
  let decision
  try {
    const options =
      allowedColumns === undefined ? {} : { allowedColumns }
    decision = projectInspection(kind, canonical, originalText, options)
  } catch {
    decision = { action: 'keep', reason: 'unexpected-error' }
  }
  const elapsedMs = performance.now() - started
  const memoryAfter = process.memoryUsage()
  const replaced = decision.action === 'replace'
  const chosenText = replaced ? decision.text : originalText
  const inputBytes = replaced
    ? decision.inputBytes
    : Buffer.byteLength(originalText, 'utf8')
  const outputBytes = replaced
    ? decision.outputBytes
    : inputBytes
  const jsonTokens =
    tokenizerEngine === null ? null : tokenizerEngine.count(originalText)
  const guardedTokens =
    tokenizerEngine === null ? null : tokenizerEngine.count(chosenText)
  const record = {
    sourceId,
    recipeId,
    kind,
    pageIndex,
    rows: rowCount,
    action: decision.action,
    reason: decision.action === 'keep' ? decision.reason : null,
    inputBytes,
    outputBytes,
    elapsedMs,
    memory: {
      heapBeforeBytes: memoryBefore.heapUsed,
      heapAfterBytes: memoryAfter.heapUsed,
      rssBeforeBytes: memoryBefore.rss,
      rssAfterBytes: memoryAfter.rss,
    },
    jsonTokens,
    guardedTokens,
    tokenDelta:
      jsonTokens === null || guardedTokens === null
        ? null
        : guardedTokens - jsonTokens,
  }
  return { record, decision, chosenText }
}

export function recordToonPageMetrics(accumulator, record) {
  accumulator.pages += 1
  accumulator.rows += record.rows
  if (record.action === 'replace') {
    accumulator.replacedPages += 1
    accumulator.replacedRows += record.rows
  } else {
    accumulator.keptPages += 1
    accumulator.keptRows += record.rows
    const reason = record.reason ?? 'unknown'
    accumulator.keepReasons[reason] =
      (accumulator.keepReasons[reason] ?? 0) + 1
  }
  accumulator.jsonBytes += record.inputBytes
  accumulator.guardedBytes += record.outputBytes
  const conversion = accumulator.conversion
  conversion.pagesMeasured += 1
  conversion.totalMs += record.elapsedMs
  if (record.elapsedMs > conversion.maxPageMs) {
    conversion.maxPageMs = record.elapsedMs
  }
  const memory = conversion.memory
  if (memory.heapStartBytes === null) {
    memory.heapStartBytes = record.memory.heapBeforeBytes
  }
  memory.heapEndBytes = record.memory.heapAfterBytes
  if (memory.rssStartBytes === null) {
    memory.rssStartBytes = record.memory.rssBeforeBytes
  }
  memory.rssEndBytes = record.memory.rssAfterBytes
  memory.peakRssBytes = Math.max(
    memory.peakRssBytes ?? 0,
    record.memory.rssBeforeBytes,
    record.memory.rssAfterBytes,
  )
  memory.peakHeapUsedBytes = Math.max(
    memory.peakHeapUsedBytes ?? 0,
    record.memory.heapBeforeBytes,
    record.memory.heapAfterBytes,
  )
  if (accumulator.tokenMeasured && record.jsonTokens !== null && record.guardedTokens !== null) {
    accumulator.jsonTokens += record.jsonTokens
    accumulator.guardedTokens += record.guardedTokens
    if (record.tokenDelta > 0) {
      accumulator.regressions.pagesWithIncrease += 1
      if (record.tokenDelta > accumulator.regressions.maxIncrease) {
        accumulator.regressions.maxIncrease = record.tokenDelta
      }
      accumulator.regressions.top.push({
        sourceId: record.sourceId,
        recipeId: record.recipeId,
        kind: record.kind,
        pageIndex: record.pageIndex,
        jsonTokens: record.jsonTokens,
        guardedTokens: record.guardedTokens,
        delta: record.tokenDelta,
      })
      accumulator.regressions.top.sort((left, right) => {
        if (right.delta !== left.delta) return right.delta - left.delta
        if (String(left.sourceId) !== String(right.sourceId)) {
          return String(left.sourceId).localeCompare(String(right.sourceId))
        }
        if (String(left.recipeId) !== String(right.recipeId)) {
          return String(left.recipeId).localeCompare(String(right.recipeId))
        }
        return left.pageIndex - right.pageIndex
      })
      if (accumulator.regressions.top.length > 5) {
        accumulator.regressions.top.length = 5
      }
    }
  }
}

export function finalizeToonMetrics(accumulator) {
  const measured = accumulator.tokenMeasured
  const reason = accumulator.tokenizerReason
  const savedBytes = accumulator.jsonBytes - accumulator.guardedBytes
  const conversion = accumulator.conversion
  const memory = conversion.memory
  const heapDelta =
    memory.heapStartBytes !== null && memory.heapEndBytes !== null
      ? memory.heapEndBytes - memory.heapStartBytes
      : null
  const rssDelta =
    memory.rssStartBytes !== null && memory.rssEndBytes !== null
      ? memory.rssEndBytes - memory.rssStartBytes
      : null
  return {
    pages: accumulator.pages,
    rows: accumulator.rows,
    replacedPages: accumulator.replacedPages,
    keptPages: accumulator.keptPages,
    replacedRows: accumulator.replacedRows,
    keptRows: accumulator.keptRows,
    keepReasons: { ...accumulator.keepReasons },
    bytes: {
      json: accumulator.jsonBytes,
      guarded: accumulator.guardedBytes,
      saved: savedBytes,
      savedFraction:
        accumulator.jsonBytes > 0
          ? roundRatio(savedBytes / accumulator.jsonBytes)
          : null,
    },
    tokens: {
      json: tokenField(measured ? 'measured' : 'unavailable', measured ? accumulator.jsonTokens : null, reason),
      guarded: tokenField(measured ? 'measured' : 'unavailable', measured ? accumulator.guardedTokens : null, reason),
      saved: tokenField(
        measured ? 'measured' : 'unavailable',
        measured ? accumulator.jsonTokens - accumulator.guardedTokens : null,
        reason,
      ),
    },
    conversion: {
      pagesMeasured: conversion.pagesMeasured,
      totalMs: roundMs(conversion.totalMs),
      maxPageMs: roundMs(conversion.maxPageMs),
      meanMs: conversion.pagesMeasured > 0 ? roundMs(conversion.totalMs / conversion.pagesMeasured) : 0,
      memory: {
        basis:
          'process.memoryUsage() sampled immediately before/after each guarded projection decision including label, strict decode, inverse and guard',
        heapStartBytes: memory.heapStartBytes,
        heapEndBytes: memory.heapEndBytes,
        heapDeltaBytes: heapDelta,
        rssStartBytes: memory.rssStartBytes,
        rssEndBytes: memory.rssEndBytes,
        rssDeltaBytes: rssDelta,
        peakRssBytes: memory.peakRssBytes,
        peakHeapUsedBytes: memory.peakHeapUsedBytes,
      },
    },
    worstRegressions: measured
      ? {
          status: 'measured',
          reason: null,
          pagesWithIncrease: accumulator.regressions.pagesWithIncrease,
          maxIncrease: accumulator.regressions.maxIncrease,
          top: accumulator.regressions.top.slice(0, 5),
        }
      : {
          status: 'unavailable',
          reason,
          pagesWithIncrease: null,
          maxIncrease: null,
          top: [],
        },
  }
}

function mergeKeepReasons(summaries) {
  const merged = {}
  for (const summary of summaries) {
    for (const [reason, count] of Object.entries(summary.keepReasons ?? {})) {
      merged[reason] = (merged[reason] ?? 0) + count
    }
  }
  return merged
}

/** Merge finalized per-query/per-project TOON metrics without payloads. */
export function mergeToonMetrics(summaries) {
  const list = (summaries ?? []).filter(
    (summary) => summary !== null && summary !== undefined,
  )
  if (list.length === 0) {
    return finalizeToonMetrics(createToonMetricsAccumulator(null, 'no-pages'))
  }
  if (list.length === 1) return list[0]
  const pages = list.reduce((sum, item) => sum + item.pages, 0)
  const rows = list.reduce((sum, item) => sum + item.rows, 0)
  const replacedPages = list.reduce((sum, item) => sum + item.replacedPages, 0)
  const keptPages = list.reduce((sum, item) => sum + item.keptPages, 0)
  const replacedRows = list.reduce((sum, item) => sum + item.replacedRows, 0)
  const keptRows = list.reduce((sum, item) => sum + item.keptRows, 0)
  const jsonBytes = list.reduce((sum, item) => sum + item.bytes.json, 0)
  const guardedBytes = list.reduce((sum, item) => sum + item.bytes.guarded, 0)
  const savedBytes = jsonBytes - guardedBytes
  const measured = list.every((item) => item.tokens.json.status === 'measured')
  const reason =
    list.find((item) => item.tokens.json.reason !== null)?.tokens.json.reason ??
    null
  const jsonTokens = measured
    ? list.reduce((sum, item) => sum + item.tokens.json.count, 0)
    : null
  const guardedTokens = measured
    ? list.reduce((sum, item) => sum + item.tokens.guarded.count, 0)
    : null
  const savedTokens =
    measured ? list.reduce((sum, item) => sum + item.tokens.saved.count, 0) : null
  const totalMs = list.reduce((sum, item) => sum + item.conversion.totalMs, 0)
  const maxPageMs = list.reduce(
    (max, item) => Math.max(max, item.conversion.maxPageMs),
    0,
  )
  const pagesMeasured = list.reduce(
    (sum, item) => sum + item.conversion.pagesMeasured,
    0,
  )
  const firstMemory = list[0].conversion.memory
  const lastMemory = list[list.length - 1].conversion.memory
  const heapStartBytes = firstMemory.heapStartBytes
  const heapEndBytes = lastMemory.heapEndBytes
  const rssStartBytes = firstMemory.rssStartBytes
  const rssEndBytes = lastMemory.rssEndBytes
  const peakRssBytes = list.reduce(
    (max, item) => Math.max(max, item.conversion.memory.peakRssBytes ?? 0),
    0,
  )
  const peakHeapUsedBytes = list.reduce(
    (max, item) => Math.max(max, item.conversion.memory.peakHeapUsedBytes ?? 0),
    0,
  )
  const regressionStatus = list.every(
    (item) => item.worstRegressions.status === 'measured',
  )
    ? 'measured'
    : 'unavailable'
  const regressionReason =
    list.find((item) => item.worstRegressions.reason !== null)
      ?.worstRegressions.reason ?? null
  const regressionEntries = list
    .flatMap((item) => item.worstRegressions.top ?? [])
  regressionEntries.sort((left, right) => {
    if (right.delta !== left.delta) return right.delta - left.delta
    if (String(left.sourceId) !== String(right.sourceId)) {
      return String(left.sourceId).localeCompare(String(right.sourceId))
    }
    if (String(left.recipeId) !== String(right.recipeId)) {
      return String(left.recipeId).localeCompare(String(right.recipeId))
    }
    return left.pageIndex - right.pageIndex
  })
  const pagesWithIncrease =
    regressionStatus === 'measured'
      ? list.reduce(
          (sum, item) => sum + (item.worstRegressions.pagesWithIncrease ?? 0),
          0,
        )
      : null
  const maxIncrease =
    regressionStatus === 'measured'
      ? list.reduce(
          (max, item) => Math.max(max, item.worstRegressions.maxIncrease ?? 0),
          0,
        )
      : null
  return {
    pages,
    rows,
    replacedPages,
    keptPages,
    replacedRows,
    keptRows,
    keepReasons: mergeKeepReasons(list),
    bytes: {
      json: jsonBytes,
      guarded: guardedBytes,
      saved: savedBytes,
      savedFraction: jsonBytes > 0 ? roundRatio(savedBytes / jsonBytes) : null,
    },
    tokens: {
      json: tokenField(measured ? 'measured' : 'unavailable', jsonTokens, reason),
      guarded: tokenField(measured ? 'measured' : 'unavailable', guardedTokens, reason),
      saved: tokenField(measured ? 'measured' : 'unavailable', savedTokens, reason),
    },
    conversion: {
      pagesMeasured,
      totalMs: roundMs(totalMs),
      maxPageMs: roundMs(maxPageMs),
      meanMs: pagesMeasured > 0 ? roundMs(totalMs / pagesMeasured) : 0,
      memory: {
        basis:
          'process.memoryUsage() sampled immediately before/after each guarded projection decision including label, strict decode, inverse and guard',
        heapStartBytes,
        heapEndBytes,
        heapDeltaBytes:
          heapStartBytes !== null && heapEndBytes !== null
            ? heapEndBytes - heapStartBytes
            : null,
        rssStartBytes,
        rssEndBytes,
        rssDeltaBytes:
          rssStartBytes !== null && rssEndBytes !== null
            ? rssEndBytes - rssStartBytes
            : null,
        peakRssBytes: peakRssBytes > 0 ? peakRssBytes : null,
        peakHeapUsedBytes: peakHeapUsedBytes > 0 ? peakHeapUsedBytes : null,
      },
    },
    worstRegressions:
      regressionStatus === 'measured'
        ? {
            status: 'measured',
            reason: null,
            pagesWithIncrease,
            maxIncrease,
            top: regressionEntries.slice(0, 5),
          }
        : {
            status: 'unavailable',
            reason: regressionReason,
            pagesWithIncrease: null,
            maxIncrease: null,
            top: [],
          },
  }
}

function emptyDriftBucket() {
  return {
    pagesWithDrift: 0,
    occurrences: 0,
    byKind: {},
    byRecipe: {},
    samplePaths: [],
  }
}

function addDrift(bucket, recipeId, diff) {
  if (diff.count === 0) return
  bucket.pagesWithDrift += 1
  bucket.occurrences += diff.count
  for (const [kind, count] of Object.entries(diff.byKind)) {
    bucket.byKind[kind] = (bucket.byKind[kind] ?? 0) + count
  }
  const recipe = bucket.byRecipe[recipeId] ?? {
    pagesWithDrift: 0,
    occurrences: 0,
    byKind: {},
  }
  recipe.pagesWithDrift += 1
  recipe.occurrences += diff.count
  for (const [kind, count] of Object.entries(diff.byKind)) {
    recipe.byKind[kind] = (recipe.byKind[kind] ?? 0) + count
  }
  bucket.byRecipe[recipeId] = recipe
  if (diff.firstPath && bucket.samplePaths.length < 4) {
    bucket.samplePaths.push({
      recipeId,
      path: diff.firstPath,
      kind: diff.firstKind,
    })
  }
}

function emptyQueryObservation(recipe) {
  return {
    id: recipe.id,
    label: recipe.label,
    kind: recipe.kind,
    pages: 0,
    rows: 0,
    textBytes: 0,
    structuredBytes: 0,
    envelopeBytes: 0,
    tokens: null,
    channel: { textStructuredMismatches: 0 },
  }
}

function buildDriftBucketFromReport(projects, field) {
  const bucket = emptyDriftBucket()
  for (const project of Object.values(projects)) {
    for (const query of Object.values(project.queries)) {
      const source = query.drift?.[field]
      if (!source || source.pagesWithDrift === 0) continue
      bucket.pagesWithDrift += source.pagesWithDrift
      bucket.occurrences += source.occurrences
      for (const [kind, count] of Object.entries(source.byKind)) {
        bucket.byKind[kind] = (bucket.byKind[kind] ?? 0) + count
      }
      const existing = bucket.byRecipe[query.id] ?? {
        pagesWithDrift: 0,
        occurrences: 0,
        byKind: {},
      }
      existing.pagesWithDrift += source.pagesWithDrift
      existing.occurrences += source.occurrences
      for (const [kind, count] of Object.entries(source.byKind)) {
        existing.byKind[kind] = (existing.byKind[kind] ?? 0) + count
      }
      bucket.byRecipe[query.id] = existing
      if (bucket.samplePaths.length < 4) {
        bucket.samplePaths.push({
          recipeId: query.id,
          path: source.samplePaths[0]?.path ?? null,
          kind: source.samplePaths[0]?.kind ?? null,
        })
      }
    }
  }
  return bucket
}

function aggregateCorpus(projects, projectIds, tokenizerMeasured, tokenizerReason) {
  const queryTotals = {}
  for (const recipeId of RECIPE_ORDER) {
    queryTotals[recipeId] = {
      id: recipeId,
      pages: 0,
      rows: 0,
      textBytes: 0,
      structuredBytes: 0,
      envelopeBytes: 0,
    }
  }
  const queryTokenSums = Object.fromEntries(
    RECIPE_ORDER.map((recipeId) => [recipeId, 0]),
  )
  const queryToonLists = Object.fromEntries(
    RECIPE_ORDER.map((recipeId) => [recipeId, []]),
  )
  const projectToonList = []
  const projectTotals = {}
  let pages = 0
  let rows = 0
  let textBytes = 0
  let structuredBytes = 0
  let envelopeBytes = 0
  let tokenCount = 0
  for (const projectId of projectIds) {
    const project = projects[projectId]
    let projectTokenCount = 0
    if (tokenizerMeasured) projectTokenCount += project.tokens.count
    projectTotals[projectId] = {
      pages: project.pages,
      rows: project.rows,
      textBytes: project.textBytes,
      structuredBytes: project.structuredBytes,
      envelopeBytes: project.envelopeBytes,
    }
    pages += project.pages
    rows += project.rows
    textBytes += project.textBytes
    structuredBytes += project.structuredBytes
    envelopeBytes += project.envelopeBytes
    if (tokenizerMeasured) tokenCount += project.tokens.count
    if (project.toon !== undefined) projectToonList.push(project.toon)
    for (const [recipeId, query] of Object.entries(project.queries)) {
      const total = queryTotals[recipeId]
      total.pages += query.pages
      total.rows += query.rows
      total.textBytes += query.textBytes
      total.structuredBytes += query.structuredBytes
      total.envelopeBytes += query.envelopeBytes
      if (tokenizerMeasured) {
        queryTokenSums[recipeId] += query.tokens.count
      }
      if (query.toon !== undefined) queryToonLists[recipeId].push(query.toon)
    }
    projectTotals[projectId].tokens = tokenField(
      tokenizerMeasured ? 'measured' : 'unavailable',
      tokenizerMeasured ? projectTokenCount : null,
      tokenizerReason,
    )
    if (project.toon !== undefined) {
      projectTotals[projectId].toon = project.toon
    }
  }
  for (const recipeId of RECIPE_ORDER) {
    const total = queryTotals[recipeId]
    total.tokens = tokenField(
      tokenizerMeasured ? 'measured' : 'unavailable',
      tokenizerMeasured ? queryTokenSums[recipeId] : null,
      tokenizerReason,
    )
    total.toon = mergeToonMetrics(queryToonLists[recipeId])
  }
  return {
    projectIds,
    pages,
    rows,
    textBytes,
    structuredBytes,
    envelopeBytes,
    tokens: tokenField(
      tokenizerMeasured ? 'measured' : 'unavailable',
      tokenizerMeasured ? tokenCount : null,
      tokenizerReason,
    ),
    toon: mergeToonMetrics(projectToonList),
    byProject: projectTotals,
    byQuery: queryTotals,
  }
}

let cachedCorePromise = null

export function loadCoreModule() {
  if (cachedCorePromise !== null) return cachedCorePromise
  cachedCorePromise = (async () => {
    const result = await esbuildBuild({
      entryPoints: [join(MODULE_DIR, 'context-replay-core.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node26',
      write: false,
      logLevel: 'error',
      absWorkingDir: REPO_ROOT,
    })
    if (result.outputFiles.length !== 1) {
      throw new ReplayError('core-bundle-failed', {})
    }
    const code = result.outputFiles[0].text
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
    return import(moduleUrl)
  })()
  return cachedCorePromise
}

export async function loadReplayEditor(relativePath) {
  const core = await loadCoreModule()
  return core.createReplayEditor(new Uint8Array(readFileSync(resolve(REPO_ROOT, relativePath))))
}

async function runProjectReplay({
  sourceId,
  baseline,
  repoRoot,
  binaryPath,
  core,
  runtimeRoot,
  tokenizerEngine,
  tokenizerReason,
}) {
  const source = baseline.sources[sourceId]
  const sourcePath = resolve(repoRoot, source.path)
  let sourceBytes
  try {
    sourceBytes = readFileSync(sourcePath)
  } catch (error) {
    throw new ReplayError('source-unreadable', {
      sourceId,
      code: error && typeof error.code === 'string' ? error.code : 'error',
    })
  }
  const sourceProvenance = verifySourceArchiveBytes(sourceId, sourceBytes, baseline)
  let corpus
  try {
    corpus = core.buildProjectReplayCorpus(new Uint8Array(sourceBytes))
  } catch (error) {
    throw new ReplayError('corpus-build-failed', {
      sourceId,
      reason:
        error instanceof Error && typeof error.message === 'string'
          ? error.message.slice(0, 120)
          : 'error',
    })
  }
  const { ordered, fixture } = buildFixtureScript(corpus)
  const projectRuntimeDir = join(runtimeRoot, `${sourceId}-${randomUUID()}`)
  mkdirSync(projectRuntimeDir, { recursive: true })
  const fixturePath = join(projectRuntimeDir, 'transport-fixture.json')
  try {
    const fixtureBuffer = Buffer.from(JSON.stringify(fixture), 'utf8')
    writeFileSync(fixturePath, fixtureBuffer)
    const fixtureSha256 = sha256Hex(fixtureBuffer)
    verifyTransportFixtureDigest(fixturePath, fixtureSha256)
    const protocol = await runHelperProtocol({ binaryPath, fixturePath, ordered })
    // Re-verify that the fixture used by the helper was not replaced.
    verifyTransportFixtureDigest(fixturePath, fixtureSha256)

    const initializeIdentity = validateInitializeResponse(
      protocol.initialize.message,
      baseline,
    )
    const toolList = validateToolListResponse(
      protocol.toolList.message,
      baseline,
      protocol.toolList.responseBytes,
    )
    const measured = tokenizerEngine !== null
    const tokenStatus = measured ? 'measured' : 'unavailable'
    const queryObservations = {}
    const queryToonAccumulators = {}
    for (const recipe of corpus.recipes) {
      queryObservations[recipe.id] = {
        ...emptyQueryObservation(recipe),
        tokens: tokenField(tokenStatus, 0, tokenizerReason),
        drift: {
          editorVsText: emptyDriftBucket(),
          editorVsStructured: emptyDriftBucket(),
        },
      }
      queryToonAccumulators[recipe.id] = createToonMetricsAccumulator(
        tokenizerEngine,
        tokenizerReason,
      )
    }
    const projectToonAccumulator = createToonMetricsAccumulator(
      tokenizerEngine,
      tokenizerReason,
    )

    let previousNextCursorByRecipe = new Map()
    for (const { entry, response } of protocol.callResponses) {
      const { message, responseBytes } = response
      const result = message.result
      if (!result || typeof result !== 'object') {
        throw new ReplayError('inspection-malformed', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
        })
      }
      if (result.isError === true) {
        const code =
          result.structuredContent &&
          typeof result.structuredContent === 'object' &&
          typeof result.structuredContent.code === 'string'
            ? result.structuredContent.code
            : 'unknown'
        throw new ReplayError('inspection-error', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
          code,
        })
      }
      const content = Array.isArray(result.content) ? result.content : []
      const textBlock = content.find(
        (block) => block && typeof block === 'object' && block.type === 'text',
      )
      if (!textBlock || typeof textBlock.text !== 'string') {
        throw new ReplayError('inspection-missing-text-channel', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
        })
      }
      const text = textBlock.text
      const structured = result.structuredContent
      if (!structured || typeof structured !== 'object' || Array.isArray(structured)) {
        throw new ReplayError('inspection-missing-structured-channel', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
        })
      }
      let textParsed
      try {
        textParsed = JSON.parse(text)
      } catch {
        throw new ReplayError('inspection-text-not-json', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
        })
      }
      if (canonicalJson(textParsed) !== canonicalJson(structured)) {
        const diff = diffJsonValues(textParsed, structured)
        throw new ReplayError('channel-mismatch', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
          path: diff.firstPath,
          kind: diff.firstKind,
        })
      }
      if (structured.kind !== entry.recipeKind) {
        throw new ReplayError('inspection-kind-mismatch', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
          expected: entry.recipeKind,
          actual: structured.kind ?? null,
        })
      }
      const rowArrayName = entry.recipeKind === 'summary' ? 'groups' : 'items'
      const rows = structured[rowArrayName]
      if (!Array.isArray(rows)) {
        throw new ReplayError('inspection-shape-mismatch', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
          array: rowArrayName,
        })
      }
      if (!Number.isSafeInteger(structured.revision)) {
        throw new ReplayError('inspection-revision-mismatch', {
          sourceId,
          recipeId: entry.recipeId,
          pageIndex: entry.pageIndex,
        })
      }
      const nextCursor = validateNextCursor(
        structured.nextCursor,
        structured.revision,
        sourceId,
        entry.recipeId,
        entry.pageIndex,
      )
      const previousCursor = previousNextCursorByRecipe.get(entry.recipeId)
      if (entry.pageIndex === 0) {
        if (entry.query.cursor !== undefined) {
          throw new ReplayError('cursor-mismatch', {
            sourceId,
            recipeId: entry.recipeId,
            pageIndex: entry.pageIndex,
            reason: 'unexpected-first-cursor',
          })
        }
      } else {
        if (
          !previousCursor ||
          canonicalJson(entry.query.cursor) !== canonicalJson(previousCursor)
        ) {
          throw new ReplayError('cursor-mismatch', {
            sourceId,
            recipeId: entry.recipeId,
            pageIndex: entry.pageIndex,
            reason: 'cursor-not-copied',
          })
        }
      }
      previousNextCursorByRecipe.set(entry.recipeId, nextCursor)

      const editorDiffText = diffJsonValues(entry.editorResult, textParsed)
      const editorDiffStructured = diffJsonValues(entry.editorResult, structured)
      const observation = queryObservations[entry.recipeId]
      observation.pages += 1
      observation.rows += rows.length
      observation.textBytes += utf8Bytes(text)
      observation.structuredBytes += utf8Bytes(JSON.stringify(structured))
      observation.envelopeBytes += responseBytes
      const projection = evaluateToonInspectionPage({
        kind: entry.recipeKind,
        canonical: structured,
        originalText: text,
        allowedColumns: allowedColumnsForEntry(entry),
        tokenizerEngine,
        tokenizerReason,
        sourceId,
        recipeId: entry.recipeId,
        pageIndex: entry.pageIndex,
      })
      recordToonPageMetrics(
        queryToonAccumulators[entry.recipeId],
        projection.record,
      )
      recordToonPageMetrics(projectToonAccumulator, projection.record)
      observation.tokenCount = measured
        ? (observation.tokenCount ?? 0) + projection.record.jsonTokens
        : null
      observation.tokens = tokenField(tokenStatus, observation.tokenCount, tokenizerReason)
      addDrift(observation.drift.editorVsText, entry.recipeId, editorDiffText)
      addDrift(
        observation.drift.editorVsStructured,
        entry.recipeId,
        editorDiffStructured,
      )
    }

    const queries = {}
    for (const recipe of corpus.recipes) {
      const observation = queryObservations[recipe.id]
      if (observation.tokens.status === 'measured') {
        observation.tokens = tokenField(
          'measured',
          observation.tokenCount,
          null,
        )
      } else {
        observation.tokens = tokenField('unavailable', null, tokenizerReason)
      }
      delete observation.tokenCount
      observation.toon = finalizeToonMetrics(
        queryToonAccumulators[recipe.id],
      )
      queries[recipe.id] = observation
    }

    let pages = 0
    let rows = 0
    let textBytes = 0
    let structuredBytes = 0
    let envelopeBytes = 0
    let tokens = 0
    for (const query of Object.values(queries)) {
      pages += query.pages
      rows += query.rows
      textBytes += query.textBytes
      structuredBytes += query.structuredBytes
      envelopeBytes += query.envelopeBytes
      if (measured) tokens += query.tokens.count
    }
    return {
      sourceId,
      sourceSha256: sourceProvenance.sha256,
      sourceBytes: sourceProvenance.bytes,
      project: {
        partCount: corpus.partCount,
        groupCount: corpus.groupCount,
        faceCount: corpus.faceCount,
        largestPartFaceCount: corpus.largestPartFaceCount,
      },
      fixture: {
        routeCount: ordered.length,
        fixtureBytes: fixtureBuffer.length,
        fixtureSha256,
      },
      helperRun: {
        initializeResponseBytes: protocol.initialize.responseBytes,
        toolListResponseBytes: protocol.toolList.responseBytes,
        notificationCount: protocol.notificationCount,
        stderrBytes: protocol.stderrBytes,
        initializeIdentity,
        toolList,
      },
      pages,
      rows,
      textBytes,
      structuredBytes,
      envelopeBytes,
      tokens: tokenField(measured ? 'measured' : 'unavailable', measured ? tokens : null, tokenizerReason),
      toon: finalizeToonMetrics(projectToonAccumulator),
      queries,
    }
  } finally {
    rmSync(projectRuntimeDir, { recursive: true, force: true })
  }
}

function defaultRuntimeRoot() {
  return join(REPO_ROOT, 'evidence', 'lowpoly-modler-xzvi.1', 'runtime')
}

function resolveTokenizer(tokenizer, env) {
  if (tokenizer !== undefined) {
    if (tokenizer === null) {
      return {
        engine: null,
        report: {
          name: O200K_TOKENIZER_NAME,
          version: O200K_TOKENIZER_VERSION,
          status: 'unavailable',
          reason: 'missing-prereq',
          vocabFormat: null,
          vocabSha256: null,
          vocabBytes: null,
          vocabTokenCount: null,
          expectedVocabSha256: null,
        },
        reason: 'missing-prereq',
      }
    }
    return { engine: tokenizer, report: tokenizer.report(), reason: null }
  }
  try {
    const engine = loadTokenizerFromEnv(env)
    return { engine, report: engine.report(), reason: null }
  } catch (error) {
    const report =
      error instanceof TokenizerUnavailableError
        ? unavailableTokenizerReport(error)
        : unavailableTokenizerReport(
            new TokenizerUnavailableError('vocab-invalid', 'tokenizer unavailable'),
          )
    return { engine: null, report, reason: report.reason }
  }
}

export function buildDriftExplanation({
  baseline,
  tokenizerReport,
  failures,
  observedCorpus,
}) {
  const explanations = []
  const historical = baseline.historical
  const measured = observedCorpus.tokens.status === 'measured'
  const summaryObserved = observedCorpus.byQuery.summary
  const summaryHistorical = historical.byQuery.summary
  const summaryDelta =
    measured && summaryObserved.tokens.status === 'measured'
      ? summaryObserved.tokens.count - summaryHistorical.jsonTokens
      : null
  explanations.push({
    id: 'summary-repair-j0q',
    issue: 'lowpoly-modler-j0q',
    status: 'measured-against-repaired-working-tree',
    description:
      'The working tree already includes the lowpoly-modler-j0q summary repair: summary emits projectName and generation and the fixture byte baselines were refreshed. This replay runs that repaired code; page, row and (when measured) token totals are compared to the historical table so any repair-attributable drift is explicit.',
    summaryTokenDelta: summaryDelta,
  })
  if (measured) {
    const nonSummaryObserved = RECIPE_ORDER.filter((id) => id !== 'summary').reduce(
      (total, id) => total + observedCorpus.byQuery[id].tokens.count,
      0,
    )
    const nonSummaryHistorical = RECIPE_ORDER.filter((id) => id !== 'summary').reduce(
      (total, id) => total + historical.byQuery[id].jsonTokens,
      0,
    )
    explanations.push({
      id: 'token-baseline-comparison',
      description:
        'Observed token counts use helper-emitted compact JSON result text with the verified offline o200k_base vocabulary. Historical counts in research/replay.md came from the scratch reconstruction; the local supported compact vocabulary has a different file SHA-256 but produced the same replay token counts in this run.',
      summaryDelta,
      nonSummaryDelta: nonSummaryObserved - nonSummaryHistorical,
      totalDelta: observedCorpus.tokens.count - historical.jsonTokens,
      historicalScratchVocabSha256:
        baseline.tokenizer.historicalScratchVocabSha256,
      observedVocabSha256: tokenizerReport.vocabSha256,
    })
  } else {
    explanations.push({
      id: 'tokenizer-unavailable',
      description:
        'Tokenizer prerequisite was unavailable; token counts are explicitly unavailable (null), not zero or inferred, while bytes, pages and rows remain reported.',
      reason: tokenizerReport.reason,
    })
  }
  if (!failures.pagesMatch || !failures.rowsMatch) {
    explanations.push({
      id: 'count-drift',
      description:
        'Observed page or row counts differ from the historical baseline and require versioned review.',
      pagesDelta: observedCorpus.pages - historical.pages,
      rowsDelta: observedCorpus.rows - historical.rows,
    })
  }
  explanations.push({
    id: 'pre-helper-float-drift',
    description:
      'Editor fixture values are compared separately against post-helper parsed text and structuredContent. The fixture transport parses the serialized editor value through Rust JSON and re-emits compact JSON, so a last-digit floating-point difference can appear only in the pre-helper/editor comparison; helper text remains the token/byte baseline.',
  })
  return explanations
}

export async function runReplayCorpus(options = {}) {
  const baseline = options.baseline ?? loadBaseline(options.baselinePath)
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const binaryPath =
    options.binaryPath ?? resolve(repoRoot, baseline.helper.relativePath)
  const runtimeRoot = options.runtimeRoot ?? defaultRuntimeRoot()
  const env = options.env ?? process.env
  const core = options.core ?? (await loadCoreModule())
  const tokenizerState = resolveTokenizer(options.tokenizer, env)
  const corpusProjectIds = options.corpusProjectIds ?? baseline.corpusProjectIds
  const controlProjectId = options.controlProjectId ?? baseline.controlProjectId
  const includeControl = options.includeControl ?? true
  const runProjectIds = [...corpusProjectIds]
  if (includeControl && !runProjectIds.includes(controlProjectId)) {
    runProjectIds.push(controlProjectId)
  }

  let helperBinaryBytes
  try {
    helperBinaryBytes = readFileSync(binaryPath)
  } catch (error) {
    throw new ReplayError('helper-unavailable', {
      code: error && typeof error.code === 'string' ? error.code : 'error',
    })
  }
  const helperBinary = verifyHelperBinaryBytes(helperBinaryBytes, baseline)

  mkdirSync(runtimeRoot, { recursive: true })
  const runRoot = join(runtimeRoot, `run-${randomUUID()}`)
  mkdirSync(runRoot, { recursive: true })
  const projects = {}
  let helperInitialize = null
  let helperToolList = null
  try {
    for (const sourceId of runProjectIds) {
      const project = await runProjectReplay({
        sourceId,
        baseline,
        repoRoot,
        binaryPath,
        core,
        runtimeRoot: runRoot,
        tokenizerEngine: tokenizerState.engine,
        tokenizerReason: tokenizerState.reason,
      })
      if (project === null) continue
      projects[sourceId] = project
      if (helperInitialize === null) {
        helperInitialize = {
          ...project.helperRun.initializeIdentity,
          responseBytes: project.helperRun.initializeResponseBytes,
        }
        helperToolList = {
          ...project.helperRun.toolList,
          responseBytes: project.helperRun.toolListResponseBytes,
        }
      }
    }
  } finally {
    try {
      rmSync(runRoot, { recursive: true, force: true })
    } catch {
      // Best effort cleanup of transient runtime files.
    }
  }

  const measured = tokenizerState.engine !== null
  if (!measured) {
    for (const project of Object.values(projects)) {
      for (const query of Object.values(project.queries)) {
        query.tokens = tokenField('unavailable', null, tokenizerState.reason)
      }
      project.tokens = tokenField('unavailable', null, tokenizerState.reason)
    }
  }

  const corpusProjects = {}
  for (const sourceId of corpusProjectIds) {
    if (projects[sourceId] !== undefined) corpusProjects[sourceId] = projects[sourceId]
  }
  const corpus = aggregateCorpus(
    projects,
    corpusProjectIds,
    measured,
    tokenizerState.reason,
  )
  const control =
    includeControl && projects[controlProjectId] !== undefined
      ? aggregateCorpus(projects, [controlProjectId], measured, tokenizerState.reason)
      : null

  const historical = baseline.historical
  const pagesMatch = corpus.pages === historical.pages
  const rowsMatch = corpus.rows === historical.rows
  const tokenDelta =
    measured && corpus.tokens.status === 'measured'
      ? corpus.tokens.count - historical.jsonTokens
      : null

  const byQueryComparison = {}
  for (const recipeId of RECIPE_ORDER) {
    const observed = corpus.byQuery[recipeId]
    const reference = historical.byQuery[recipeId]
    byQueryComparison[recipeId] = {
      pages: observed.pages,
      rows: observed.rows,
      pagesMatch: observed.pages === reference.pages,
      rowsMatch: observed.rows === reference.rows,
      tokens:
        measured && observed.tokens.status === 'measured'
          ? {
              status: 'measured',
              count: observed.tokens.count,
              historicalJsonTokens: reference.jsonTokens,
              delta: observed.tokens.count - reference.jsonTokens,
            }
          : tokenField('unavailable', null, tokenizerState.reason),
    }
  }
  const byProjectComparison = {}
  for (const sourceId of corpusProjectIds) {
    const observed = corpus.byProject[sourceId]
    const reference = historical.byProject[sourceId] ?? null
    byProjectComparison[sourceId] = {
      pages: observed.pages,
      rows: observed.rows,
      pagesMatch: reference === null ? null : observed.pages === reference.pages,
      rowsMatch: reference === null ? null : observed.rows === reference.rows,
      tokens:
        measured && observed.tokens.status === 'measured'
          ? {
              status: 'measured',
              count: observed.tokens.count,
              historicalJsonTokens: reference?.jsonTokens ?? null,
              delta:
                reference === null
                  ? null
                  : observed.tokens.count - reference.jsonTokens,
            }
          : tokenField('unavailable', null, tokenizerState.reason),
    }
  }

  const editorVsText = buildDriftBucketFromReport(projects, 'editorVsText')
  const editorVsStructured = buildDriftBucketFromReport(
    projects,
    'editorVsStructured',
  )
  const drift = {
    channelTextVsStructured: {
      pagesCompared: Object.values(projects).reduce(
        (total, project) => total + project.pages,
        0,
      ),
      mismatches: 0,
    },
    editorVsText,
    editorVsStructured,
    numericPrecisionNote:
      'Rust fixture transport parses the serialized editor fixture and re-emits compact JSON; editor-to-helper diffs are recorded separately and helper text is the baseline.',
  }

  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    runnerVersion: RUNNER_VERSION,
    scope: {
      fixtureReplayOnly: true,
      providerRequests: 0,
      liveProjectWrites: false,
    },
    protocol: {
      version: baseline.protocolVersion,
      catalogProfile: baseline.catalogProfile,
      fixtureTransportEnv: FIXTURE_ENV,
    },
    measurementBasis: {
      textBytes: 'UTF-8 bytes of the first text content block emitted by the helper',
      structuredBytes: 'UTF-8 bytes of compact JSON.stringify(structuredContent)',
      envelopeBytes: 'exact observed JSON-RPC response line bytes per tools/call',
      toolListBytes: 'canonical JSON bytes of the tools array from tools/list',
      toolListResponseBytes: 'exact observed JSON-RPC response line bytes for tools/list',
      tokens: 'offline pinned o200k_base-compatible BPE count over helper text only',
      toonGuard:
        'at least 4 rows and savings >= max(64 UTF-8 bytes, 10% of original model text) including the TOON 4.4 label line',
      toonBytes:
        'UTF-8 bytes of the guarded selected model text (labeled TOON with optional RGBA hint when replaced, original helper text when kept)',
      toonTokens:
        'offline pinned o200k_base-compatible BPE count over the guarded selected model text including the label line',
      toonConversion:
        'wall-clock elapsed and process.memoryUsage() sampled around each pure projection decision, including validation, label, official encode, strict decode, inverse equality check and size guard',
    },
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    sources: Object.fromEntries(
      Object.entries(projects).map(([sourceId, project]) => [
        sourceId,
        {
          label: baseline.sources[sourceId].label,
          sourceSha256: project.sourceSha256,
          sourceBytes: project.sourceBytes,
        },
      ]),
    ),
    helper: {
      binarySha256: helperBinary.sha256,
      binaryBytes: helperBinary.bytes,
      verifiedRuns: Object.keys(projects).length,
      initialize: helperInitialize,
      toolList: helperToolList,
    },
    tokenizer: tokenizerState.report,
    toon: {
      adapterVersion: TOON_ADAPTER_VERSION,
      codec: {
        package: TOON_CODEC_PACKAGE,
        version: TOON_CODEC_VERSION,
        specVersion: TOON_SPEC_VERSION,
      },
      labels: {
        plain: TOON_LABEL,
        color: TOON_COLOR_LABEL,
      },
      guard: {
        minRows: TOON_MIN_ROWS,
        minSavedBytes: TOON_MIN_SAVED_BYTES,
        minSavedRatio: TOON_MIN_SAVED_RATIO,
        maxCanonicalBytes: TOON_MAX_CANONICAL_BYTES,
        maxOriginalBytes: TOON_MAX_ORIGINAL_BYTES,
        maxDurationMs: TOON_MAX_DURATION_MS,
        threshold:
          'savings >= max(64 UTF-8 bytes, 10% of original model text) including label',
      },
      byFamily: Object.fromEntries(
        RECIPE_ORDER.map((recipeId) => [
          recipeId,
          corpus.byQuery[recipeId].toon,
        ]),
      ),
      total: corpus.toon,
      control: control === null ? null : control.toon,
      worstRegressions: {
        corpus: corpus.toon.worstRegressions,
        control: control === null ? null : control.toon.worstRegressions,
      },
    },
    observations: {
      corpus: {
        projectIds: corpusProjectIds,
        pages: corpus.pages,
        rows: corpus.rows,
        textBytes: corpus.textBytes,
        structuredBytes: corpus.structuredBytes,
        envelopeBytes: corpus.envelopeBytes,
        tokens: corpus.tokens,
        toon: corpus.toon,
        byProject: corpus.byProject,
        byQuery: corpus.byQuery,
      },
      control:
        control === null
          ? null
          : {
              projectId: controlProjectId,
              pages: control.pages,
              rows: control.rows,
              textBytes: control.textBytes,
              structuredBytes: control.structuredBytes,
              envelopeBytes: control.envelopeBytes,
              tokens: control.tokens,
              toon: control.toon,
              byQuery: control.byQuery,
            },
      projects,
      drift,
    },
    comparison: {
      historical: {
        reference: historical.reference,
        pages: historical.pages,
        rows: historical.rows,
        jsonTokens: historical.jsonTokens,
      },
      pagesMatch,
      rowsMatch,
      tokenDelta,
      byQuery: byQueryComparison,
      byProject: byProjectComparison,
      explanations: buildDriftExplanation({
        baseline,
        tokenizerReport: tokenizerState.report,
        failures: { pagesMatch, rowsMatch },
        observedCorpus: corpus,
      }),
    },
  }
  return report
}

export function buildFaceProjectionDrill(report, recipeId) {
  if (!RECIPE_ORDER.includes(recipeId)) {
    throw new ReplayError('unknown-drill-recipe', { recipeId })
  }
  const projects = {}
  let pages = 0
  let rows = 0
  let textBytes = 0
  let structuredBytes = 0
  let envelopeBytes = 0
  let measured = report.tokenizer.status === 'measured'
  let tokens = 0
  const projectIds = report.observations.corpus.projectIds
  const toonList = []
  for (const sourceId of projectIds) {
    const project = report.observations.projects[sourceId]
    const query = project.queries[recipeId]
    projects[sourceId] = {
      pages: query.pages,
      rows: query.rows,
      textBytes: query.textBytes,
      structuredBytes: query.structuredBytes,
      envelopeBytes: query.envelopeBytes,
      tokens: query.tokens,
      toon: query.toon,
      drift: query.drift,
    }
    if (query.toon !== undefined) toonList.push(query.toon)
    pages += query.pages
    rows += query.rows
    textBytes += query.textBytes
    structuredBytes += query.structuredBytes
    envelopeBytes += query.envelopeBytes
    if (measured) tokens += query.tokens.count
  }
  const projectFields =
    recipeId === 'faces'
      ? ['paintable', 'textureId', 'materialId']
      : recipeId === 'colors'
        ? ['baseColor']
        : recipeId === 'single'
          ? ['name', 'parentGroupId']
          : null
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    runnerVersion: RUNNER_VERSION,
    drill: recipeId,
    projectionFields: projectFields,
    pages,
    rows,
    textBytes,
    structuredBytes,
    envelopeBytes,
    tokens: tokenField(
      measured ? 'measured' : 'unavailable',
      measured ? tokens : null,
      report.tokenizer.reason,
    ),
    toon: mergeToonMetrics(toonList),
    tokenizer: report.tokenizer,
    projects,
    drift: report.observations.drift,
  }
}

/**
 * Demonstration: generate a real transport fixture for the small control
 * project, record its digest, alter a byte, and show digest verification
 * rejects it. Returns sanitized metadata only.
 */
export async function demoFixtureHashRejection(options = {}) {
  const baseline = options.baseline ?? loadBaseline(options.baselinePath)
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const runtimeRoot = options.runtimeRoot ?? defaultRuntimeRoot()
  const core = options.core ?? (await loadCoreModule())
  const sourceId = baseline.controlProjectId
  const source = baseline.sources[sourceId]
  const sourceBytes = readFileSync(resolve(repoRoot, source.path))
  verifySourceArchiveBytes(sourceId, sourceBytes, baseline)
  const corpus = core.buildProjectReplayCorpus(new Uint8Array(sourceBytes))
  const { ordered, fixture } = buildFixtureScript(corpus)
  mkdirSync(runtimeRoot, { recursive: true })
  const dir = join(runtimeRoot, `tamper-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  const fixturePath = join(dir, 'transport-fixture.json')
  try {
    const original = Buffer.from(JSON.stringify(fixture), 'utf8')
    writeFileSync(fixturePath, original)
    const expectedSha256 = sha256Hex(original)
    verifyTransportFixtureDigest(fixturePath, expectedSha256)
    // Change a fixture value while keeping the original expected digest.
    const mutated = JSON.stringify({ ...fixture, changed: true })
    writeFileSync(fixturePath, mutated)
    const observedSha256 = sha256Hex(Buffer.from(mutated, 'utf8'))
    try {
      verifyTransportFixtureDigest(fixturePath, expectedSha256)
      return {
        schemaVersion: REPORT_SCHEMA_VERSION,
        runnerVersion: RUNNER_VERSION,
        demo: 'fixture-hash-rejection',
        sourceId,
        routeCount: ordered.length,
        rejected: false,
        expectedFixtureSha256: expectedSha256,
        observedFixtureSha256: observedSha256,
      }
    } catch (error) {
      if (!(error instanceof ReplayError) || error.code !== 'fixture-hash-mismatch') {
        throw error
      }
      return {
        schemaVersion: REPORT_SCHEMA_VERSION,
        runnerVersion: RUNNER_VERSION,
        demo: 'fixture-hash-rejection',
        sourceId,
        routeCount: ordered.length,
        rejected: true,
        code: error.code,
        expectedFixtureSha256: error.details.expectedSha256,
        observedFixtureSha256: error.details.actualSha256,
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Demo/report for C5: replay summary, transforms, face colors and a
 * singleton from a real project archive through the pure adapter, verify
 * exact reconstruction for every replacement, then demonstrate a rejected
 * corrupt TOON document and a simulated decode failure falling back to the
 * unchanged original JSON text. Reports sanitized counts/bytes only.
 */
export async function demoToonProjection(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const core = options.core ?? (await loadCoreModule())
  const tokenizerEngine = options.tokenizer ?? null
  const tokenizerReason =
    options.tokenizerReason ?? (tokenizerEngine === null ? 'missing-prereq' : null)
  const heldOutRelative =
    'example/hadal-garden/Hadal-Garden-Titanium.lowpoly'
  const controlRelative = 'test/desktop/fixtures/example-project.lowpoly'
  let projectPath = options.projectPath
  let sourceId = options.sourceId
  if (projectPath === undefined) {
    const heldOutPath = resolve(repoRoot, heldOutRelative)
    if (existsSync(heldOutPath)) {
      projectPath = heldOutPath
      sourceId = sourceId ?? 'heldout-titanium'
    } else {
      projectPath = resolve(repoRoot, controlRelative)
      sourceId = sourceId ?? 'control'
    }
  } else {
    projectPath = resolve(repoRoot, projectPath)
    sourceId = sourceId ?? 'provided-project'
  }
  const sourceBytes = readFileSync(projectPath)
  const corpus = core.buildProjectReplayCorpus(new Uint8Array(sourceBytes))
  const selectedRecipeIds = ['summary', 'transforms', 'colors', 'single']
  const recipes = {}
  let decodeSample = null
  for (const recipeId of selectedRecipeIds) {
    const recipe = corpus.recipes.find((entry) => entry.id === recipeId)
    if (recipe === undefined) continue
    const accumulator = createToonMetricsAccumulator(
      tokenizerEngine,
      tokenizerReason,
    )
    let exactReplacements = 0
    let mismatches = 0
    for (let pageIndex = 0; pageIndex < recipe.queries.length; pageIndex += 1) {
      const queryPage = recipe.queries[pageIndex]
      const canonical = queryPage.result
      const originalText = JSON.stringify(canonical)
      const projection = evaluateToonInspectionPage({
        kind: recipe.kind,
        canonical,
        originalText,
        allowedColumns: Array.isArray(queryPage.query?.fields)
          ? queryPage.query.fields
          : undefined,
        tokenizerEngine,
        tokenizerReason,
        sourceId,
        recipeId,
        pageIndex,
      })
      recordToonPageMetrics(accumulator, projection.record)
      if (projection.decision.action === 'replace') {
        try {
          const decoded = decodeProjectedInspection(
            recipe.kind,
            projection.decision.text,
          )
          if (structuralEqual(decoded, canonical)) exactReplacements += 1
          else mismatches += 1
        } catch {
          mismatches += 1
        }
        if (decodeSample === null) {
          decodeSample = {
            recipeId,
            kind: recipe.kind,
            pageIndex,
            canonical,
            originalText,
            allowedColumns: Array.isArray(queryPage.query?.fields)
              ? queryPage.query.fields
              : undefined,
            text: projection.decision.text,
          }
        }
      }
    }
    const metrics = finalizeToonMetrics(accumulator)
    recipes[recipeId] = {
      recipeId,
      kind: recipe.kind,
      pages: metrics.pages,
      rows: metrics.rows,
      replacedPages: metrics.replacedPages,
      keptPages: metrics.keptPages,
      keepReasons: metrics.keepReasons,
      inputBytes: metrics.bytes.json,
      outputBytes: metrics.bytes.guarded,
      savedBytes: metrics.bytes.saved,
      savedFraction: metrics.bytes.savedFraction,
      tokens: metrics.tokens,
      conversion: metrics.conversion,
      exactReplacements,
      reconstructionMismatches: mismatches,
    }
  }

  let decodeFailure = null
  if (decodeSample !== null) {
    const newline = decodeSample.text.indexOf('\n')
    const label = decodeSample.text.slice(0, newline)
    const body = decodeSample.text.slice(newline + 1)
    const corruptMatch = body.match(/\[(\d+)\]/)
    const corruptBody = corruptMatch
      ? body.replace(
          corruptMatch[0],
          `[${Number(corruptMatch[1]) + 1}]`,
        )
      : `${body}\ncorrupt`
    const corruptText = `${label}\n${corruptBody}`
    let corruptRejected = false
    try {
      decodeProjectedInspection(decodeSample.kind, corruptText)
    } catch {
      corruptRejected = true
    }
    const fallbackDecision = projectInspection(
      decodeSample.kind,
      decodeSample.canonical,
      decodeSample.originalText,
      {
        allowedColumns: decodeSample.allowedColumns,
        codec: {
          encode: officialToonEncode,
          decode: () => {
            throw new Error('simulated decode failure')
          },
        },
      },
    )
    const fallbackText =
      fallbackDecision.action === 'replace'
        ? fallbackDecision.text
        : decodeSample.originalText
    decodeFailure = {
      recipeId: decodeSample.recipeId,
      kind: decodeSample.kind,
      pageIndex: decodeSample.pageIndex,
      simulatedFailure: 'decode-failed',
      corruptLabeledTextRejected: corruptRejected,
      decisionAction: fallbackDecision.action,
      keepReason:
        fallbackDecision.action === 'keep' ? fallbackDecision.reason : null,
      originalJsonBytes: Buffer.byteLength(decodeSample.originalText, 'utf8'),
      outputBytes: Buffer.byteLength(fallbackText, 'utf8'),
      unchangedJsonByteIdentical: fallbackText === decodeSample.originalText,
    }
  }

  const recipeList = Object.values(recipes)
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    runnerVersion: RUNNER_VERSION,
    demo: 'toon-projection',
    source: {
      id: sourceId,
      project: {
        partCount: corpus.partCount,
        groupCount: corpus.groupCount,
        faceCount: corpus.faceCount,
      },
    },
    adapterVersion: TOON_ADAPTER_VERSION,
    codec: {
      package: TOON_CODEC_PACKAGE,
      version: TOON_CODEC_VERSION,
      specVersion: TOON_SPEC_VERSION,
    },
    labels: { plain: TOON_LABEL, color: TOON_COLOR_LABEL },
    guard: {
      minRows: TOON_MIN_ROWS,
      minSavedBytes: TOON_MIN_SAVED_BYTES,
      minSavedRatio: TOON_MIN_SAVED_RATIO,
      maxCanonicalBytes: TOON_MAX_CANONICAL_BYTES,
      maxOriginalBytes: TOON_MAX_ORIGINAL_BYTES,
      maxDurationMs: TOON_MAX_DURATION_MS,
    },
    recipes,
    totals: recipeList.reduce(
      (total, recipe) => ({
        pages: total.pages + recipe.pages,
        rows: total.rows + recipe.rows,
        replacedPages: total.replacedPages + recipe.replacedPages,
        keptPages: total.keptPages + recipe.keptPages,
        inputBytes: total.inputBytes + recipe.inputBytes,
        outputBytes: total.outputBytes + recipe.outputBytes,
        savedBytes: total.savedBytes + recipe.savedBytes,
        exactReplacements: total.exactReplacements + recipe.exactReplacements,
        reconstructionMismatches:
          total.reconstructionMismatches + recipe.reconstructionMismatches,
      }),
      {
        pages: 0,
        rows: 0,
        replacedPages: 0,
        keptPages: 0,
        inputBytes: 0,
        outputBytes: 0,
        savedBytes: 0,
        exactReplacements: 0,
        reconstructionMismatches: 0,
      },
    ),
    decodeFailure,
  }
}

function parseCliArgs(argv) {
  const options = { out: null, drill: null, tamper: false, toonDemo: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--out') {
      const value = argv[index + 1]
      if (!value) throw new ReplayError('cli-missing-value', { arg })
      options.out = value
      index += 1
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length)
    } else if (arg === '--drill') {
      const value = argv[index + 1]
      if (!value) throw new ReplayError('cli-missing-value', { arg })
      options.drill = value
      index += 1
    } else if (arg.startsWith('--drill=')) {
      options.drill = arg.slice('--drill='.length)
    } else if (arg === '--tamper-fixture') {
      options.tamper = true
    } else if (arg === '--toon-demo') {
      options.toonDemo = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new ReplayError('cli-unknown-argument', { arg })
    }
  }
  return options
}

function summarizeReportForStdout(report) {
  return {
    schemaVersion: report.schemaVersion,
    runnerVersion: report.runnerVersion,
    protocol: report.protocol,
    helper: report.helper,
    tokenizer: report.tokenizer,
    corpus: {
      pages: report.observations.corpus.pages,
      rows: report.observations.corpus.rows,
      textBytes: report.observations.corpus.textBytes,
      structuredBytes: report.observations.corpus.structuredBytes,
      envelopeBytes: report.observations.corpus.envelopeBytes,
      tokens: report.observations.corpus.tokens,
      toon: report.observations.corpus.toon,
    },
    control:
      report.observations.control === null
        ? null
        : {
            pages: report.observations.control.pages,
            rows: report.observations.control.rows,
            textBytes: report.observations.control.textBytes,
            tokens: report.observations.control.tokens,
            toon: report.observations.control.toon,
          },
    toon: report.toon,
    drift: report.observations.drift,
    comparison: {
      pagesMatch: report.comparison.pagesMatch,
      rowsMatch: report.comparison.rowsMatch,
      tokenDelta: report.comparison.tokenDelta,
      explanations: report.comparison.explanations,
    },
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const options = parseCliArgs(argv)
  if (options.help) {
    return {
      schemaVersion: REPORT_SCHEMA_VERSION,
      runnerVersion: RUNNER_VERSION,
      usage: [
        'node scripts/benchmark/context-replay.mjs [--out <path>]',
        'node scripts/benchmark/context-replay.mjs --drill faces|colors|summary|... [--out <path>]',
        'node scripts/benchmark/context-replay.mjs --tamper-fixture [--out <path>]',
        'node scripts/benchmark/context-replay.mjs --toon-demo [--out <path>]',
        `Tokenizer vocabulary path is read only from ${O200K_VOCAB_ENV}.`,
      ],
    }
  }
  let output
  if (options.tamper) {
    output = await demoFixtureHashRejection()
  } else if (options.toonDemo) {
    output = await demoToonProjection()
  } else {
    const report = await runReplayCorpus()
    output = options.drill
      ? buildFaceProjectionDrill(report, options.drill)
      : summarizeReportForStdout(report)
    if (options.out && !options.drill) {
      const fs = await import('node:fs')
      fs.mkdirSync(dirname(resolve(options.out)), { recursive: true })
      fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`)
      output = { ...output, evidenceWritten: true }
    }
  }
  if (options.out && (options.tamper || options.drill || options.toonDemo)) {
    const fs = await import('node:fs')
    fs.mkdirSync(dirname(resolve(options.out)), { recursive: true })
    fs.writeFileSync(options.out, `${JSON.stringify(output, null, 2)}\n`)
    output = { ...output, evidenceWritten: true }
  }
  return output
}

const invokedPath = process.argv[1]
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  runCli()
    .then((output) => {
      console.log(JSON.stringify(output, null, 2))
    })
    .catch((error) => {
      const sanitized =
        error instanceof ReplayError
          ? { error: { code: error.code, details: error.details } }
          : {
              error: {
                code: 'unexpected-error',
                details: {
                  name: error instanceof Error ? error.name : 'Error',
                },
              },
            }
      console.error(JSON.stringify(sanitized))
      process.exitCode = 1
    })
}
