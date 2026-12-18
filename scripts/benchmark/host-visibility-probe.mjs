/**
 * Disposable host visibility probe and synthetic MCP diagnostic fixture (C2).
 *
 * A diagnostic fixture result carries only distinct benign text and structured
 * channel markers. Simulated client shapes forward it to a controlled local
 * model sink on 127.0.0.1, where requests are transiently analyzed using
 * trusted server identity + tool-call/origin-request provenance. Only
 * sanitized aggregate counts/classifications are returned or persisted.
 *
 * Never sends a probe through a real project, user config or provider model.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  HOST_VISIBILITY_SCHEMA_VERSION,
  buildHostVisibilityReport,
  computeUnknownAspects,
  formatHostVisibilityReport,
  sanitizeHostVisibilityResult,
} from './host-visibility-schema.mjs'
import {
  MODEL_SINK_BIND,
  sendModelRequest,
  startModelSink,
} from './local-model-sink.mjs'

export const PROBE_VERSION = 'host-visibility-probe-v1'
export const PROBE_SCHEMA_VERSION = 1
export const OPENCODE_DISPOSITION_VERSION = 'opencode-disposition-v1'

export const DIAGNOSTIC_SERVER_NAME = 'modler-visibility-fixture'
export const DIAGNOSTIC_SERVER_VERSION = '1.0.0'
export const DIAGNOSTIC_TOOL = 'visibility_diagnostic'

/** Distinct benign synthetic markers; they are never prompts or scene data. */
export const TEXT_MARKER = 'VISIBILITY_TEXT_MARKER_ALPHA_7F3A'
export const STRUCTURED_MARKER = 'VISIBILITY_STRUCTURED_MARKER_BETA_9C1B'

const HISTORY_STAGES = ['firstContinuation', 'subsequentTurn', 'compaction']
const STAGE_NAMES = new Set(HISTORY_STAGES)

function canonicalize(value) {
  if (value === null) return 'null'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('invalid number')
    return JSON.stringify(value)
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  if (value === undefined) return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalize(entry)).join(',')}]`
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
      .join(',')}}`
  }
  return 'null'
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function digestValue(value) {
  return sha256Hex(canonicalize(value))
}

export const DIAGNOSTIC_SERVER_IDENTITY = sha256Hex(
  `${DIAGNOSTIC_SERVER_NAME}@${DIAGNOSTIC_SERVER_VERSION}`,
)

export function createDiagnosticResult() {
  return {
    content: [
      {
        type: 'text',
        text: `Synthetic diagnostic fixture result ${TEXT_MARKER}`,
      },
    ],
    structuredContent: {
      kind: 'visibility_diagnostic',
      marker: STRUCTURED_MARKER,
    },
    isError: false,
  }
}

export function createDiagnosticFixture({
  callId = 'call-diagnostic-001',
  originRequestId = 'mcp-request-001',
} = {}) {
  if (typeof callId !== 'string' || callId.length === 0) {
    throw new TypeError('invalid call id')
  }
  if (typeof originRequestId !== 'string' || originRequestId.length === 0) {
    throw new TypeError('invalid request id')
  }
  const server = {
    name: DIAGNOSTIC_SERVER_NAME,
    version: DIAGNOSTIC_SERVER_VERSION,
    identity: DIAGNOSTIC_SERVER_IDENTITY,
  }
  const correlation = {
    serverIdentity: server.identity,
    toolCallId: callId,
    originRequestId,
  }
  const result = createDiagnosticResult()
  return {
    server,
    tool: DIAGNOSTIC_TOOL,
    correlation,
    result,
    history: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'synthetic diagnostic request' }],
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: callId,
            toolName: DIAGNOSTIC_TOOL,
            serverIdentity: server.identity,
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: callId,
            serverIdentity: server.identity,
            originRequestId,
            result: structuredClone(result),
          },
        ],
      },
    ],
  }
}

function countOccurrences(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) {
    return 0
  }
  return haystack.split(needle).length - 1
}

function countStructuredMarker(value, marker, seen = new WeakSet()) {
  if (typeof value === 'string') return countOccurrences(value, marker)
  if (value === null || typeof value !== 'object') return 0
  if (seen.has(value)) return 0
  seen.add(value)
  if (Array.isArray(value)) {
    return value.reduce((total, entry) => total + countStructuredMarker(entry, marker, seen), 0)
  }
  return Object.values(value).reduce(
    (total, entry) => total + countStructuredMarker(entry, marker, seen),
    0,
  )
}

function countBlockTextMarkers(block, marker) {
  if (typeof block.content === 'string') {
    return countOccurrences(block.content, marker)
  }
  if (!Array.isArray(block.content)) return 0
  let total = 0
  for (const entry of block.content) {
    if (
      entry &&
      typeof entry === 'object' &&
      entry.type === 'text' &&
      typeof entry.text === 'string'
    ) {
      total += countOccurrences(entry.text, marker)
    }
  }
  return total
}

function blockContainsAnyMarker(block) {
  return (
    countBlockTextMarkers(block, TEXT_MARKER) > 0 ||
    countBlockTextMarkers(block, STRUCTURED_MARKER) > 0 ||
    countStructuredMarker(block.structuredContent, TEXT_MARKER, new WeakSet()) > 0 ||
    countStructuredMarker(block.structuredContent, STRUCTURED_MARKER, new WeakSet()) > 0
  )
}

function toolResultBlocks(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.messages)) {
    return []
  }
  const blocks = []
  for (const message of request.messages) {
    if (!message || typeof message !== 'object') continue
    if (message.type === 'tool_result' || message.type === 'tool-result') {
      blocks.push(message)
    }
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (
          block &&
          typeof block === 'object' &&
          (block.type === 'tool_result' || block.type === 'tool-result')
        ) {
          blocks.push(block)
        }
      }
    }
  }
  return blocks
}

function provenanceStatus(block, expected) {
  const provenance = block.provenance
  if (provenance === null || typeof provenance !== 'object' || Array.isArray(provenance)) {
    return 'missing'
  }
  const fields = ['serverIdentity', 'toolCallId', 'originRequestId']
  for (const field of fields) {
    if (typeof provenance[field] !== 'string' || provenance[field].length === 0) {
      return 'missing'
    }
  }
  if (
    provenance.serverIdentity !== expected.serverIdentity ||
    provenance.toolCallId !== expected.toolCallId ||
    provenance.originRequestId !== expected.originRequestId
  ) {
    return 'mismatch'
  }
  return 'matched'
}

function validateCorrelation(expected) {
  if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
    throw new TypeError('invalid correlation descriptor')
  }
  for (const field of ['serverIdentity', 'toolCallId', 'originRequestId']) {
    if (typeof expected[field] !== 'string' || expected[field].length === 0) {
      throw new TypeError('invalid correlation descriptor')
    }
  }
}

function classifyChannels(text, structured) {
  return text && structured
    ? 'both'
    : text
      ? 'text'
      : structured
        ? 'structured'
        : 'neither'
}

function analyzeCatalog(request, expected) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.tools)) {
    return { catalogVisible: null, toolsListed: null }
  }
  const catalogVisible = request.tools.some(
    (tool) =>
      tool &&
      typeof tool === 'object' &&
      tool.name === DIAGNOSTIC_TOOL &&
      tool.serverIdentity === expected.serverIdentity,
  )
  return { catalogVisible, toolsListed: request.tools.length }
}

/**
 * Transiently analyze one outgoing model request. Only trusted provenance that
 * matches the expected server identity + call + origin request contributes to
 * counts. Raw content never leaves this function.
 */
export function analyzeModelRequest(request, expected) {
  validateCorrelation(expected)
  const stage =
    request &&
    typeof request === 'object' &&
    typeof request.stage === 'string' &&
    STAGE_NAMES.has(request.stage)
      ? request.stage
      : null
  if (
    request === null ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    request.opaque === true
  ) {
    return {
      stage,
      opaque: true,
      provenance: 'opaque',
      matchedBlocks: 0,
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      counts: { text: null, structured: null, total: null },
      catalogVisible: null,
      toolsListed: null,
      uncorrelatedMarkers: false,
    }
  }
  const catalog = analyzeCatalog(request, expected)
  const blocks = toolResultBlocks(request)
  if (blocks.length === 0) {
    return {
      stage,
      opaque: false,
      provenance: 'absent',
      matchedBlocks: 0,
      channelVisibility: { text: false, structured: false, classification: 'neither' },
      counts: { text: 0, structured: 0, total: 0 },
      ...catalog,
      uncorrelatedMarkers: false,
    }
  }
  let matchedBlocks = 0
  let missingProvenance = false
  let mismatchedProvenance = false
  let uncorrelatedMarkers = false
  let textCount = 0
  let structuredCount = 0
  for (const block of blocks) {
    const status = provenanceStatus(block, expected)
    if (status !== 'matched') {
      if (status === 'missing') missingProvenance = true
      else mismatchedProvenance = true
      if (blockContainsAnyMarker(block)) uncorrelatedMarkers = true
      continue
    }
    matchedBlocks += 1
    textCount += countBlockTextMarkers(block, TEXT_MARKER)
    structuredCount += countStructuredMarker(
      block.structuredContent,
      STRUCTURED_MARKER,
      new WeakSet(),
    )
  }
  if (matchedBlocks === 0) {
    return {
      stage,
      opaque: false,
      provenance: mismatchedProvenance ? 'mismatch' : 'missing',
      matchedBlocks: 0,
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      counts: { text: null, structured: null, total: null },
      ...catalog,
      uncorrelatedMarkers,
    }
  }
  const text = textCount > 0
  const structured = structuredCount > 0
  return {
    stage,
    opaque: false,
    provenance: 'matched',
    matchedBlocks,
    channelVisibility: {
      text,
      structured,
      classification: classifyChannels(text, structured),
    },
    counts: {
      text: textCount,
      structured: structuredCount,
      total: textCount + structuredCount,
    },
    ...catalog,
    uncorrelatedMarkers,
  }
}

function unknownStage(status = 'unknown') {
  return { status, text: null, structured: null, total: null }
}

function observedStage(counts) {
  return {
    status: 'observed',
    text: counts.text,
    structured: counts.structured,
    total: counts.total,
  }
}

const UNKNOWN_HISTORY = {
  firstContinuation: unknownStage(),
  subsequentTurn: unknownStage(),
  compaction: unknownStage(),
}

const UNKNOWN_COPIES = { text: null, structured: null, total: null }
const UNKNOWN_CHANNELS = { text: null, structured: null, classification: 'unknown' }
const UNKNOWN_DISCOVERY = {
  mode: 'unknown',
  catalogVisible: null,
  deferredDiscovery: null,
  toolsListed: null,
}

/**
 * Simulated host shapes used only by this disposable probe. Each shape is a
 * synthetic client contract, never a real client configuration.
 */
export const SIMULATED_HOST_SHAPES = Object.freeze({
  'text-only': {
    id: 'text-only',
    client: 'simulated-text-only-host',
    version: '1.0.0',
    mode: 'sink',
    channels: { text: true, structured: false },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 0 },
    isolatedRequestSupport: 'supported',
  },
  'structured-only': {
    id: 'structured-only',
    client: 'simulated-structured-only-host',
    version: '1.0.0',
    mode: 'sink',
    channels: { text: false, structured: true },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 0 },
    isolatedRequestSupport: 'supported',
  },
  both: {
    id: 'both',
    client: 'simulated-both-channel-host',
    version: '1.0.0',
    mode: 'sink',
    channels: { text: true, structured: true },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 1 },
    isolatedRequestSupport: 'supported',
  },
  neither: {
    id: 'neither',
    client: 'simulated-neither-host',
    version: '1.0.0',
    mode: 'sink',
    channels: { text: false, structured: false },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 1 },
    isolatedRequestSupport: 'supported',
  },
  deferred: {
    id: 'deferred',
    client: 'simulated-deferred-discovery-host',
    version: '1.0.0',
    mode: 'sink',
    channels: { text: true, structured: false },
    discovery: 'deferred',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 0 },
    isolatedRequestSupport: 'supported',
  },
  'missing-provenance': {
    id: 'missing-provenance',
    client: 'simulated-missing-provenance-host',
    version: '1.0.0',
    mode: 'sink',
    provenance: 'missing',
    channels: { text: true, structured: true },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 0 },
    isolatedRequestSupport: 'unknown',
  },
  opaque: {
    id: 'opaque',
    client: 'simulated-opaque-host',
    version: '1.0.0',
    mode: 'sink',
    opaque: true,
    channels: { text: false, structured: false },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 1 },
    isolatedRequestSupport: 'unknown',
  },
  'hook-only': {
    id: 'hook-only',
    client: 'simulated-hook-only-host',
    version: '1.0.0',
    mode: 'hook',
    channels: { text: false, structured: false },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 1 },
    isolatedRequestSupport: 'unknown',
  },
  unknown: {
    id: 'unknown',
    client: 'simulated-unknown-host',
    version: '1.0.0',
    mode: 'none',
    channels: { text: false, structured: false },
    discovery: 'eager',
    historyCopies: { firstContinuation: 1, subsequentTurn: 1, compaction: 1 },
    isolatedRequestSupport: 'unknown',
  },
})

function resolveShape(shape) {
  if (typeof shape === 'string') {
    const resolved = SIMULATED_HOST_SHAPES[shape]
    if (resolved === undefined) throw new TypeError('unknown simulated host shape')
    return resolved
  }
  if (shape === null || typeof shape !== 'object' || Array.isArray(shape)) {
    throw new TypeError('invalid simulated host shape')
  }
  return shape
}

function createOutgoingResultBlock(shape, fixture, copyIndex) {
  const block = {
    type: 'tool_result',
    toolCallId: fixture.correlation.toolCallId,
    toolName: DIAGNOSTIC_TOOL,
  }
  if (shape.provenance !== 'missing') {
    block.provenance = { ...fixture.correlation }
  }
  if (shape.channels?.text === true) {
    block.content = [
      {
        type: 'text',
        text: `Synthetic diagnostic fixture result ${TEXT_MARKER} copy ${copyIndex + 1}`,
      },
    ]
  } else if (shape.id === 'neither') {
    block.content = [
      { type: 'text', text: 'Synthetic diagnostic fixture result omitted' },
    ]
  } else {
    block.content = []
  }
  if (shape.channels?.structured === true) {
    block.structuredContent = {
      kind: 'visibility_diagnostic',
      marker: STRUCTURED_MARKER,
      copy: copyIndex + 1,
    }
  }
  return block
}

function createOutgoingRequest({
  shape,
  fixture,
  stage,
  requestId,
  includeCatalog,
  copies,
}) {
  const base = {
    requestId,
    stage,
    model: 'diagnostic-fixture-model',
  }
  if (shape.opaque === true) {
    return {
      ...base,
      opaque: true,
      sealedEnvelope: Buffer.from(`synthetic-opaque-${stage}`).toString('base64'),
    }
  }
  const messages = [
    {
      role: 'user',
      content: [{ type: 'text', text: `synthetic diagnostic ${stage} continuation` }],
    },
  ]
  if (copies > 0) {
    for (let index = 0; index < copies; index += 1) {
      messages.push({
        role: 'user',
        content: [createOutgoingResultBlock(shape, fixture, index)],
      })
    }
  } else {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: 'synthetic compacted summary without diagnostic result' },
      ],
    })
  }
  const tools = includeCatalog
    ? [
        {
          name: DIAGNOSTIC_TOOL,
          serverIdentity: fixture.correlation.serverIdentity,
        },
      ]
    : []
  return { ...base, messages, tools }
}

function rowFromShape(shape, fixture, observations, canonicalInfo) {
  const sinkObserved = shape.mode === 'sink' && observations.length > 0
  const observationLayer =
    shape.mode === 'hook'
      ? 'hook-visible'
      : sinkObserved
        ? 'outgoing-model-request-observed'
        : 'provider-unknown'
  const evidenceSource =
    shape.mode === 'hook'
      ? 'hook-event'
      : sinkObserved
        ? 'local-sink'
        : 'unavailable'

  let channelVisibility = { ...UNKNOWN_CHANNELS }
  let copiesPerCall = { ...UNKNOWN_COPIES }
  let history = structuredClone(UNKNOWN_HISTORY)
  let toolDiscovery = { ...UNKNOWN_DISCOVERY }
  let serverAttribution = 'unknown'

  const matchingObservation = observations.find(
    (entry) => entry.provenance === 'matched',
  )
  const anyOpaque = observations.some((entry) => entry.opaque === true)

  if (matchingObservation) {
    channelVisibility = { ...matchingObservation.channelVisibility }
    copiesPerCall = { ...matchingObservation.counts }
    serverAttribution = 'trusted-call-identity'
  } else if (anyOpaque) {
    serverAttribution = 'opaque'
  } else if (sinkObserved && observations.length > 0) {
    serverAttribution = 'unavailable'
  }

  if (observations.length > 0) {
    for (const stage of HISTORY_STAGES) {
      const observation = observations.find((entry) => entry.stage === stage)
      if (
        observation &&
        (observation.provenance === 'matched' || observation.provenance === 'absent')
      ) {
        history[stage] = observedStage(observation.counts)
      } else {
        history[stage] = unknownStage()
      }
    }
    const catalogObservations = observations.filter(
      (entry) => typeof entry.catalogVisible === 'boolean',
    )
    if (catalogObservations.length === observations.length && observations.length > 0) {
      const firstCatalog = catalogObservations[0].catalogVisible
      const anyCatalog = catalogObservations.some((entry) => entry.catalogVisible)
      const deferredDiscovery = firstCatalog === false && anyCatalog === true
      const toolsListed = observations.reduce((maximum, entry) => {
        if (typeof entry.toolsListed === 'number') {
          return Math.max(maximum, entry.toolsListed)
        }
        return maximum
      }, 0)
      toolDiscovery = {
        mode: deferredDiscovery ? 'deferred' : 'eager',
        catalogVisible: anyCatalog,
        deferredDiscovery,
        toolsListed,
      }
    }
  }

  const isolatedRequestSupport = matchingObservation
    ? (shape.isolatedRequestSupport ?? 'supported')
    : shape.isolatedRequestSupport === 'supported'
      ? 'unknown'
      : (shape.isolatedRequestSupport ?? 'unknown')

  const row = {
    schemaVersion: HOST_VISIBILITY_SCHEMA_VERSION,
    client: shape.client,
    version: shape.version,
    adapterVersion: PROBE_VERSION,
    isolatedRequestSupport,
    serverAttribution,
    channelVisibility,
    copiesPerCall,
    history,
    toolDiscovery,
    observationLayer,
    evidenceSource,
    unknown: [],
  }
  row.unknown = computeUnknownAspects(row)
  const clean = sanitizeHostVisibilityResult(row)
  return { row: clean, canonical: canonicalInfo, fixtureDigest: digestValue(fixture) }
}

/**
 * Run simulated host shapes through the local sink. Returns sanitized rows plus
 * canonical-data digests proving stored fixture result/history did not mutate.
 */
export async function runHostVisibilityProbe({
  shapes = Object.keys(SIMULATED_HOST_SHAPES),
} = {}) {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    throw new TypeError('shapes must be a non-empty array')
  }
  const resolvedShapes = shapes.map(resolveShape)
  const rows = []
  const canonical = {}
  let activeAnalyzer = null

  const sink = await startModelSink({
    onRequest: async (parsed) => {
      if (activeAnalyzer !== null) activeAnalyzer(parsed)
    },
  })
  try {
    for (const shape of resolvedShapes) {
      if (typeof shape.id !== 'string' || typeof shape.client !== 'string') {
        throw new TypeError('invalid simulated host shape')
      }
      const fixture = createDiagnosticFixture({
        callId: `call-${shape.id}-001`,
        originRequestId: `mcp-${shape.id}-001`,
      })
      const digestBefore = {
        result: digestValue(fixture.result),
        history: digestValue(fixture.history),
      }
      const observations = []
      if (shape.mode === 'sink') {
        activeAnalyzer = (parsed) => {
          observations.push(analyzeModelRequest(parsed, fixture.correlation))
        }
        try {
          let includeCatalog = shape.discovery !== 'deferred'
          for (const stage of HISTORY_STAGES) {
            if (stage === 'subsequentTurn' && shape.discovery === 'deferred') {
              includeCatalog = true
            }
            const copies = shape.historyCopies?.[stage] ?? 0
            const request = createOutgoingRequest({
              shape,
              fixture,
              stage,
              requestId: `req-${shape.id}-${stage}`,
              includeCatalog,
              copies,
            })
            await sendModelRequest(sink.url, request)
          }
        } finally {
          activeAnalyzer = null
        }
      } else if (shape.mode === 'hook') {
        // A hook event alone is hook-visible; no outgoing request is observed.
        observations.push({
          hookEventOnly: true,
          stage: 'firstContinuation',
          opaque: false,
          provenance: 'hook-only',
          matchedBlocks: 0,
          channelVisibility: { ...UNKNOWN_CHANNELS },
          counts: { ...UNKNOWN_COPIES },
          catalogVisible: null,
          toolsListed: null,
          uncorrelatedMarkers: false,
        })
      }
      const digestAfter = {
        result: digestValue(fixture.result),
        history: digestValue(fixture.history),
      }
      const canonicalInfo = {
        resultSha256: digestAfter.result,
        historySha256: digestAfter.history,
        untouched:
          digestBefore.result === digestAfter.result &&
          digestBefore.history === digestAfter.history,
      }
      const { row } = rowFromShape(shape, fixture, observations, canonicalInfo)
      rows.push(row)
      canonical[shape.id] = canonicalInfo
    }
  } finally {
    await sink.close()
  }
  const report = buildHostVisibilityReport(rows)
  const sinkStats = sink.stats()
  return {
    schemaVersion: PROBE_SCHEMA_VERSION,
    probeVersion: PROBE_VERSION,
    report,
    canonical: {
      allUntouched: Object.values(canonical).every((entry) => entry.untouched),
      shapes: canonical,
    },
    sink: {
      bind: MODEL_SINK_BIND,
      requests: sinkStats.requests,
      bytes: sinkStats.bytes,
      rejected: sinkStats.rejected,
      handlerErrors: sinkStats.handlerErrors,
    },
  }
}

/**
 * OpenCode v2.5.1 disposition derived from read-only local binary/CHANGELOG
 * inspection. No user config is touched and no provider/model call is made.
 */
export function buildOpenCodeDisposition({ version = '2.5.1' } = {}) {
  if (typeof version !== 'string' || version.length === 0) {
    throw new TypeError('invalid opencode version')
  }
  const supportedVersion = version === '2.5.1'
  const safeVersion = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/.test(version)
    ? version
    : '0.0.0'
  const row = {
    schemaVersion: HOST_VISIBILITY_SCHEMA_VERSION,
    client: 'opencode',
    version: safeVersion,
    adapterVersion: null,
    isolatedRequestSupport: 'unknown',
    serverAttribution: 'unknown',
    channelVisibility: { ...UNKNOWN_CHANNELS },
    copiesPerCall: { ...UNKNOWN_COPIES },
    history: structuredClone(UNKNOWN_HISTORY),
    toolDiscovery: { ...UNKNOWN_DISCOVERY },
    observationLayer: 'provider-unknown',
    evidenceSource: 'unavailable',
    unknown: [],
  }
  row.unknown = computeUnknownAspects(row)
  const cleanRow = sanitizeHostVisibilityResult(row)
  return {
    schemaVersion: PROBE_SCHEMA_VERSION,
    probeVersion: PROBE_VERSION,
    dispositionVersion: OPENCODE_DISPOSITION_VERSION,
    disposition: {
      client: 'opencode',
      version,
      verifiedVersion: supportedVersion,
      adapterVersion: null,
      status: 'unsupported',
      capability:
        'isolated-per-MCP-result-context-copy-with-trusted-server-and-call-provenance',
      observationLayer: 'provider-unknown',
      evidenceSource: 'read-only-local-binary-inspection',
      notes: [
        'Local OpenCode v2.5.1 binary and changelog expose server plugin session hooks including context, compaction, generate, title, retry, model.request, http.request, http.response, execute.before and execute.after.',
        'session.hook("context") mutates session-wide request messages and hook options filter only by providerID; no documented per-MCP-server/tool-call isolated request copy or structuredContent provenance contract is exposed.',
        'session.hook("http.request") receives the raw provider HTTP request without MCP server or tool-call provenance.',
        'No provider-free isolated request probe or credentials were used; outgoing channel, catalog and history visibility stay explicitly unknown and production remains canonical JSON.',
      ],
    },
    capabilityRow: cleanRow,
  }
}

export function detectLocalOpenCodeVersion() {
  const result = spawnSync('opencode', ['--version'], {
    encoding: 'utf8',
    timeout: 10000,
  })
  if (result.status !== 0 || typeof result.stdout !== 'string') return null
  const match = /opencode\s+v?([0-9][0-9A-Za-z._+-]*)/i.exec(result.stdout.trim())
  return match ? match[1] : null
}

export async function runVisibilityDemo({
  shapes = Object.keys(SIMULATED_HOST_SHAPES),
  opencodeVersion,
  detectOpenCode = opencodeVersion === undefined,
} = {}) {
  const probe = await runHostVisibilityProbe({ shapes })
  const resolvedOpenCodeVersion = detectOpenCode
    ? (detectLocalOpenCodeVersion() ?? 'unknown')
    : opencodeVersion
  const opencode = buildOpenCodeDisposition({
    version: resolvedOpenCodeVersion,
  })
  return {
    schemaVersion: PROBE_SCHEMA_VERSION,
    probeVersion: PROBE_VERSION,
    scope: {
      simulatedLocalRequestsOnly: true,
      providerCalls: 0,
      userConfigChanges: false,
      liveProjectWrites: false,
    },
    report: probe.report,
    canonical: probe.canonical,
    sink: probe.sink,
    opencode,
  }
}

function parseCliArgs(argv) {
  const options = { out: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--out') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('argument requires a value')
      }
      options.out = value
      continue
    }
    throw new Error('unknown argument')
  }
  return options
}

async function main(argv) {
  const options = parseCliArgs(argv)
  if (options.help) {
    process.stdout.write(
      'Usage: node scripts/benchmark/host-visibility-probe.mjs [--out <evidence-dir>]\n',
    )
    return 0
  }
  const demo = await runVisibilityDemo()
  process.stdout.write(`${formatHostVisibilityReport(demo.report)}\n`)
  process.stdout.write(
    `canonical-untouched: ${demo.canonical.allUntouched}\n` +
      `opencode-disposition: ${demo.opencode.disposition.status} ` +
      `(${demo.opencode.disposition.capability})\n`,
  )
  if (options.out !== null) {
    mkdirSync(options.out, { recursive: true })
    writeFileSync(
      join(options.out, 'host-visibility-demo.json'),
      `${JSON.stringify(
        {
          schemaVersion: demo.schemaVersion,
          probeVersion: demo.probeVersion,
          scope: demo.scope,
          report: demo.report,
          canonical: demo.canonical,
          sink: demo.sink,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    writeFileSync(
      join(options.out, 'opencode-disposition.json'),
      `${JSON.stringify(demo.opencode, null, 2)}\n`,
      'utf8',
    )
  }
  return 0
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch (error) {
    console.error(
      `error: ${error instanceof Error ? error.message : 'host visibility probe failed'}`,
    )
    process.exitCode = 1
  }
}
