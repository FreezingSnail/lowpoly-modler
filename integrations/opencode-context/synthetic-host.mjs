/**
 * Disposable synthetic V2-hook host for C6 tests and demo.
 *
 * Holds an immutable stored transcript (stored tool results are never
 * mutated), builds outgoing request copies, invokes the adapter hook and can
 * send the disposable copy to the loopback local model sink. Only sanitized
 * aggregate observations are returned; raw payloads are transient.
 */
import { createHash } from 'node:crypto'

import {
  ELIGIBLE_TOOL_NAME,
  VERIFIED_HOST_QUALIFICATION,
  applyContextHook,
} from './adapter.mjs'
import { sendModelRequest } from '../../scripts/benchmark/local-model-sink.mjs'

export const SYNTHETIC_HOST_NAME = VERIFIED_HOST_QUALIFICATION.host
export const SYNTHETIC_HOST_VERSION = VERIFIED_HOST_QUALIFICATION.version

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

export function digestValue(value) {
  return sha256Hex(canonicalize(value))
}

export function createSyntheticServer({
  name = 'lowpoly_modler',
  version = 'compact-fixture-1',
} = {}) {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    typeof version !== 'string' ||
    version.length === 0
  ) {
    throw new TypeError('invalid synthetic server descriptor')
  }
  return { name, version, identity: sha256Hex(`${name}@${version}`) }
}

function summaryCanonical() {
  return {
    kind: 'summary',
    revision: 7,
    projectName: 'Synthetic Painted Part',
    generation: 'generation-synthetic-1',
    selection: { partCount: 0, groupCount: 5, faceCount: 0 },
    totals: {
      partCount: 12,
      groupCount: 5,
      faceCount: 30,
      paintableFaceCount: 20,
      clipCount: 2,
      materialCount: 1,
    },
    groups: Array.from({ length: 5 }, (_, index) => ({
      groupId: `group-${index}`,
      parentGroupId: index === 0 ? null : `group-${index - 1}`,
      partCount: index + 1,
      groupCount: index,
      faceCount: index * 2,
      paintableFaceCount: index,
    })),
    nextCursor: null,
  }
}

function partsCanonical() {
  return {
    kind: 'parts',
    revision: 7,
    scope: { groupId: 'hull', partId: null, includeDescendants: true },
    items: Array.from({ length: 5 }, (_, index) => ({
      id: `part-synthetic-${index}`,
      name: `Synthetic Part ${index}`,
      parentGroupId: index === 0 ? null : `group-${index % 2}`,
    })),
    nextCursor: null,
  }
}

function facesCanonical({ nextCursor = null } = {}) {
  return {
    kind: 'faces',
    revision: 7,
    scope: { groupId: null, partId: 'part-synthetic-0', includeDescendants: false },
    items: Array.from({ length: 6 }, (_, index) => ({
      id: `part-synthetic-0-face-${index}`,
      partId: 'part-synthetic-0',
      baseColor: [10 + index, 20 + index, 30 + index, 255 - index],
    })),
    nextCursor,
  }
}

export function createSyntheticInspectionResult(
  kind = 'faces',
  { nextCursor = null } = {},
) {
  let canonical
  if (kind === 'summary') canonical = summaryCanonical()
  else if (kind === 'parts') canonical = partsCanonical()
  else if (kind === 'faces') canonical = facesCanonical({ nextCursor })
  else throw new TypeError('unsupported synthetic inspection kind')
  const text = JSON.stringify(canonical)
  return {
    content: [{ type: 'text', text }],
    structuredContent: structuredClone(canonical),
    isError: false,
  }
}

/**
 * Create a disposable synthetic V2-hook host. Stored transcript messages are
 * never mutated by request building or by the hook adapter.
 */
export function createSyntheticV2Host({
  server = createSyntheticServer(),
  generation = 'generation-synthetic-1',
} = {}) {
  const storedMessages = [
    {
      role: 'user',
      content: [{ type: 'text', text: 'synthetic continuation request' }],
    },
  ]
  const callIndex = new Map()

  function appendToolExchange({
    callId,
    originRequestId,
    toolName = ELIGIBLE_TOOL_NAME,
    result = null,
    resultServer = server,
  }) {
    if (typeof callId !== 'string' || callId.length === 0) {
      throw new TypeError('invalid callId')
    }
    if (typeof originRequestId !== 'string' || originRequestId.length === 0) {
      throw new TypeError('invalid originRequestId')
    }
    const storedResult =
      result === null
        ? createSyntheticInspectionResult()
        : structuredClone(result)
    const block = {
      type: 'tool_result',
      toolCallId: callId,
      toolName,
      provenance: {
        serverIdentity: resultServer.identity,
        toolCallId: callId,
        originRequestId,
      },
      ...structuredClone(storedResult),
    }
    const origin = {
      type: 'tool_call',
      toolCallId: callId,
      toolName,
      serverIdentity: resultServer.identity,
    }
    storedMessages.push({ role: 'assistant', content: [origin] })
    storedMessages.push({ role: 'user', content: [block] })
    callIndex.set(`${resultServer.identity}:${callId}:${originRequestId}`, {
      server: resultServer,
      callId,
      originRequestId,
      toolName,
      block,
    })
    return block
  }

  function storedTranscript() {
    return structuredClone(storedMessages)
  }

  function storedTranscriptDigest() {
    return digestValue(storedMessages)
  }

  function createHook({
    callId,
    originRequestId,
    toolName = ELIGIBLE_TOOL_NAME,
    server: hookServer = server,
    status = 'success',
    generation: hookGeneration = generation,
    overrides = {},
  } = {}) {
    return {
      kind: 'context',
      hookVersion: VERIFIED_HOST_QUALIFICATION.hookVersion,
      verified: true,
      qualificationId: VERIFIED_HOST_QUALIFICATION.id,
      host: {
        name: VERIFIED_HOST_QUALIFICATION.host,
        version: VERIFIED_HOST_QUALIFICATION.version,
      },
      version: VERIFIED_HOST_QUALIFICATION.version,
      capability: VERIFIED_HOST_QUALIFICATION.capability,
      isolatedRequestSupport: VERIFIED_HOST_QUALIFICATION.isolatedRequestSupport,
      server: { ...hookServer },
      call: {
        toolCallId: callId,
        originRequestId,
        toolName,
        status,
      },
      generation: hookGeneration,
      ...overrides,
    }
  }

  function buildRequest({
    stage = 'firstContinuation',
    generation: requestGeneration = generation,
    requestId = 'synthetic-request-1',
    extraMessages = [],
    messages = null,
    tools = [],
    permissions = { edit: false, write: false },
    client = { name: SYNTHETIC_HOST_NAME, version: SYNTHETIC_HOST_VERSION },
    cancelled = false,
    model = 'synthetic-fixture-model',
  } = {}) {
    return {
      requestId,
      stage,
      model,
      client,
      generation: requestGeneration,
      cancelled,
      tools: structuredClone(tools),
      permissions: structuredClone(permissions),
      messages:
        messages === null
          ? [...structuredClone(storedMessages), ...structuredClone(extraMessages)]
          : structuredClone(messages),
    }
  }

  function storedResultFor({
    callId = null,
    toolCallId = null,
    originRequestId,
    server: lookupServer = server,
  }) {
    const id = callId ?? toolCallId
    const entry = callIndex.get(`${lookupServer.identity}:${id}:${originRequestId}`)
    if (entry === undefined) throw new Error('unknown synthetic call')
    return entry
  }

  return {
    server,
    generation,
    appendToolExchange,
    storedTranscript,
    storedTranscriptDigest,
    storedResultFor,
    createHook,
    buildRequest,
  }
}

/**
 * Transiently summarize one outgoing request for one expected call. Returns
 * only counts/flags, never raw text, payloads or paths.
 */
export function observeOutgoingRequest(request, expected) {
  if (
    !request ||
    typeof request !== 'object' ||
    !Array.isArray(request.messages) ||
    !expected ||
    typeof expected !== 'object'
  ) {
    return { observed: false }
  }
  const {
    serverIdentity,
    toolCallId,
    originRequestId,
    toolName = ELIGIBLE_TOOL_NAME,
  } = expected
  let matchedBlocks = 0
  let labelCount = 0
  let jsonTextCount = 0
  let structuredContentCount = 0
  let toolCallIdMatch = true
  let nonTextContent = 0
  let resultBlocks = 0
  let otherResultBlocks = 0
  const resultIds = new Set()

  const visit = (block) => {
    if (!block || typeof block !== 'object') return
    if (block.type !== 'tool_result' && block.type !== 'tool-result') return
    resultBlocks += 1
    if (typeof block.toolCallId === 'string') resultIds.add(block.toolCallId)
    const provenance = block.provenance
    const matches =
      provenance &&
      typeof provenance === 'object' &&
      provenance.serverIdentity === serverIdentity &&
      provenance.toolCallId === toolCallId &&
      provenance.originRequestId === originRequestId &&
      (block.toolCallId === undefined || block.toolCallId === toolCallId) &&
      (block.toolName === undefined || block.toolName === toolName)
    if (!matches) {
      otherResultBlocks += 1
      return
    }
    matchedBlocks += 1
    if (block.toolCallId !== toolCallId) toolCallIdMatch = false
    if (Object.prototype.hasOwnProperty.call(block, 'structuredContent')) {
      structuredContentCount += 1
    }
    const content = Array.isArray(block.content) ? block.content : []
    for (const entry of content) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.type !== 'text' || typeof entry.text !== 'string') {
        nonTextContent += 1
        continue
      }
      if (
        entry.text.startsWith('TOON 4.4\n') ||
        entry.text.startsWith('TOON 4.4 (')
      ) {
        labelCount += 1
        continue
      }
      try {
        const parsed = JSON.parse(entry.text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          jsonTextCount += 1
        }
      } catch {
        // non-JSON text is not counted as duplicate JSON
      }
    }
  }

  for (const message of request.messages) {
    if (!message || typeof message !== 'object') continue
    if (message.type === 'tool_result' || message.type === 'tool-result') {
      visit(message)
    }
    if (Array.isArray(message.content)) {
      for (const block of message.content) visit(block)
    }
  }

  return {
    observed: true,
    requestId: typeof request.requestId === 'string' ? request.requestId : null,
    stage: typeof request.stage === 'string' ? request.stage : null,
    matchedBlocks,
    labelCount,
    jsonTextCount,
    structuredContentCount,
    nonTextContent,
    toolCallIdMatch,
    resultBlocks,
    otherResultBlocks,
    toolCallIds: [...resultIds].sort(),
    bytes: Buffer.byteLength(JSON.stringify(request), 'utf8'),
  }
}

/**
 * Apply the adapter, send the disposable request to the loopback sink and
 * return sanitized observations plus canonical untouched digests.
 */
export async function sendHookRequestToSink({
  sinkUrl,
  host,
  request,
  hook,
  config,
  expected,
}) {
  const transcriptBefore = host.storedTranscriptDigest()
  const applied = applyContextHook({ request, hook, config })
  const observation = observeOutgoingRequest(applied.request, expected)
  const reply = await sendModelRequest(sinkUrl, applied.request)
  const transcriptAfter = host.storedTranscriptDigest()
  return {
    changed: applied.changed,
    decision: applied.decision,
    outgoing: applied.request,
    observation,
    reply,
    canonical: {
      transcriptSha256: transcriptAfter,
      transcriptUntouched: transcriptBefore === transcriptAfter,
    },
  }
}
