/**
 * Opt-in OpenCode V2 session-context adapter (C6).
 *
 * This module is packaged outside automatic OpenCode plugin discovery and is
 * disabled by default. It is a pure, version-gated transformation over one
 * disposable outgoing model-request copy. It never mutates the stored
 * transcript, server stdio result, tool-call IDs, tool arguments, permissions,
 * structuredContent on the server result, or any non-eligible block.
 *
 * Activation requires ALL of:
 *   - an explicit enabled config (manual enable; default off),
 *   - a verified V2 session-context hook from a qualified V2 host,
 *   - a trusted, explicitly approved MCP server identity,
 *   - a matched originating successful inspect_scene tool call/result
 *     attribution (server identity + toolCallId + originRequestId),
 *   - a continuation stage with matching generation (not compaction/generate),
 *   - exact C5 eligibility (single text channel, matching structured copy for
 *     the same call when present, validated canonical inspection page, TOON
 *     replace decision).
 *
 * Every unsupported, malformed, incompatible or uncertain path returns the
 * original request reference unchanged (byte-identical pass-through). The C5
 * adapter (`scripts/benchmark/toon-adapter.mjs`) owns encoding, strict
 * round-trip validation and the size/savings guard; any `keep` decision is a
 * byte-identical pass-through.
 */
import {
  TOON_COLOR_LABEL,
  TOON_LABEL,
  decodeProjectedInspection,
  projectInspection,
} from '../../scripts/benchmark/toon-adapter.mjs'

export const OPENCODE_CONTEXT_ADAPTER_VERSION = 'opencode-context-adapter-c6-v1'
export const SUPPORTED_HOOK_VERSION = 'v2'
export const SUPPORTED_HOOK_KIND = 'context'
export const ELIGIBLE_TOOL_NAME = 'inspect_scene'
export const VERIFIED_HOST_QUALIFICATION = Object.freeze({
  id: 'opencode-context-synthetic-v2-host-v1',
  host: 'synthetic-v2-hook-host',
  version: '1.0.0',
  hookVersion: SUPPORTED_HOOK_VERSION,
  capability:
    'isolated-per-MCP-result-context-copy-with-trusted-server-and-call-provenance',
  isolatedRequestSupport: 'supported',
})

export const ALLOWED_CONTINUATION_STAGES = Object.freeze([
  'firstContinuation',
  'subsequentTurn',
])

export const SKIPPED_HOOK_KINDS = Object.freeze([
  'compaction',
  'generate',
  'title',
  'retry',
  'summarize',
])

export const ELIGIBLE_KINDS = Object.freeze(['summary', 'parts', 'faces'])

const TOON_LABEL_PREFIXES = [`${TOON_LABEL}\n`, `${TOON_COLOR_LABEL}\n`]
const TOOL_RESULT_TYPES = new Set(['tool_result', 'tool-result'])
const TOOL_CALL_TYPES = new Set(['tool_call', 'tool-call'])

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function isGeneration(value) {
  return isNonEmptyString(value) || (Number.isSafeInteger(value) && value >= 0)
}

/** Deep JSON-value equivalence ignoring object key order. */
function equivalentJsonValue(left, right) {
  if (typeof left === 'number' || typeof right === 'number') {
    return (
      typeof left === 'number' &&
      typeof right === 'number' &&
      Number.isFinite(left) &&
      Number.isFinite(right) &&
      Object.is(left, right)
    )
  }
  if (left === right) return true
  if (typeof left !== typeof right) return false
  if (left === null || right === null) return left === right
  if (typeof left === 'string' || typeof left === 'boolean') {
    return left === right
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    if (left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!equivalentJsonValue(left[index], right[index])) return false
    }
    return true
  }
  if (typeof left === 'object') {
    if (!isPlainObject(left) || !isPlainObject(right)) return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (const key of leftKeys) {
      if (!hasOwn(right, key)) return false
      if (!equivalentJsonValue(left[key], right[key])) return false
    }
    return true
  }
  return false
}

function passThrough(request, reason) {
  return {
    request,
    changed: false,
    decision: { action: 'keep', reason },
  }
}

function validApprovedServers(approvedServers) {
  if (!Array.isArray(approvedServers) || approvedServers.length === 0) return null
  const normalized = []
  for (const entry of approvedServers) {
    if (!isPlainObject(entry)) return null
    if (
      !isNonEmptyString(entry.name) ||
      !isNonEmptyString(entry.version) ||
      !isNonEmptyString(entry.identity)
    ) {
      return null
    }
    normalized.push({
      name: entry.name,
      version: entry.version,
      identity: entry.identity,
    })
  }
  return normalized
}

function matchesQualification(hook) {
  if (!isPlainObject(hook)) return false
  if (hook.kind !== SUPPORTED_HOOK_KIND) return false
  if (hook.hookVersion !== SUPPORTED_HOOK_VERSION) return false
  if (hook.verified !== true) return false
  if (hook.qualificationId !== VERIFIED_HOST_QUALIFICATION.id) return false
  if (hook.capability !== VERIFIED_HOST_QUALIFICATION.capability) return false
  if (hook.isolatedRequestSupport !== 'supported') return false
  if (hook.version !== VERIFIED_HOST_QUALIFICATION.version) return false
  const host = hook.host
  if (!isPlainObject(host)) return false
  if (host.name !== VERIFIED_HOST_QUALIFICATION.host) return false
  if (host.version !== VERIFIED_HOST_QUALIFICATION.version) return false
  return true
}

function extractOriginServerIdentity(block) {
  if (isNonEmptyString(block.serverIdentity)) return block.serverIdentity
  if (isPlainObject(block.provenance) && isNonEmptyString(block.provenance.serverIdentity)) {
    return block.provenance.serverIdentity
  }
  return null
}

function matchesOrigin(block, server, call) {
  if (!isPlainObject(block)) return false
  if (!TOOL_CALL_TYPES.has(block.type)) return false
  if (block.toolCallId !== call.toolCallId) return false
  if (typeof block.toolName !== 'string' || block.toolName !== call.toolName) {
    return false
  }
  return extractOriginServerIdentity(block) === server.identity
}

function matchesResult(block, server, call) {
  if (!isPlainObject(block)) return false
  if (!TOOL_RESULT_TYPES.has(block.type)) return false
  if (hasOwn(block, 'toolCallId') && block.toolCallId !== call.toolCallId) {
    return false
  }
  if (hasOwn(block, 'toolName') && block.toolName !== call.toolName) {
    return false
  }
  const provenance = block.provenance
  if (!isPlainObject(provenance)) return false
  if (!isNonEmptyString(provenance.serverIdentity)) return false
  if (!isNonEmptyString(provenance.toolCallId)) return false
  if (!isNonEmptyString(provenance.originRequestId)) return false
  return (
    provenance.serverIdentity === server.identity &&
    provenance.toolCallId === call.toolCallId &&
    provenance.originRequestId === call.originRequestId
  )
}

function collectOrigins(messages, server, call) {
  const origins = []
  for (const message of messages) {
    if (!isPlainObject(message)) continue
    if (message.role !== 'assistant') continue
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (matchesOrigin(block, server, call)) {
        origins.push({ message, block })
      }
    }
  }
  return origins
}

function collectResults(messages, server, call) {
  const results = []
  const visit = (message, block) => {
    if (matchesResult(block, server, call)) results.push(block)
  }
  for (const message of messages) {
    if (!isPlainObject(message)) continue
    if (TOOL_RESULT_TYPES.has(message.type)) visit(message, message)
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) visit(message, block)
  }
  return results
}

function isProjectedLabelText(text) {
  return TOON_LABEL_PREFIXES.some((prefix) => text.startsWith(prefix))
}

function validateAlreadyProjectedText(text) {
  const newline = text.indexOf('\n')
  if (newline <= 0) return false
  const label = text.slice(0, newline)
  if (label !== TOON_LABEL && label !== TOON_COLOR_LABEL) return false
  try {
    if (label === TOON_COLOR_LABEL) {
      const decoded = decodeProjectedInspection('faces', text)
      return isPlainObject(decoded) && decoded.kind === 'faces'
    }
    // Derive the kind after strict decode through the known C5 entry point.
    for (const candidate of ELIGIBLE_KINDS) {
      try {
        const decoded = decodeProjectedInspection(candidate, text)
        if (isPlainObject(decoded) && decoded.kind === candidate) return true
      } catch {
        // try next kind
      }
    }
    return false
  } catch {
    return false
  }
}

function decideBlock(block) {
  if (!isPlainObject(block)) return { status: 'skip', reason: 'invalid-result-block' }
  if (block.isError === true) return { status: 'skip', reason: 'error-result' }
  if (block.status === 'error') return { status: 'skip', reason: 'error-result' }
  if (hasOwn(block, 'error') && block.error !== undefined && block.error !== null) {
    return { status: 'skip', reason: 'error-result' }
  }
  const content = block.content
  if (!Array.isArray(content)) return { status: 'skip', reason: 'invalid-content' }
  if (content.length === 0) return { status: 'skip', reason: 'invalid-content' }
  if (content.length !== 1) return { status: 'skip', reason: 'mixed-content' }
  const entry = content[0]
  if (!isPlainObject(entry) || entry.type !== 'text' || !isNonEmptyString(entry.text)) {
    return { status: 'skip', reason: 'mixed-content' }
  }
  const text = entry.text
  if (isProjectedLabelText(text)) {
    if (hasOwn(block, 'structuredContent')) {
      return { status: 'skip', reason: 'ambiguous-projected' }
    }
    if (!validateAlreadyProjectedText(text)) {
      return { status: 'skip', reason: 'invalid-projection' }
    }
    return { status: 'already-projected', reason: 'already-projected' }
  }
  if (text.includes(`${TOON_LABEL}\n`) || text.includes(`${TOON_COLOR_LABEL}\n`)) {
    return { status: 'skip', reason: 'ambiguous-mixed-content' }
  }
  let canonical
  try {
    canonical = JSON.parse(text)
  } catch {
    return { status: 'skip', reason: 'invalid-text' }
  }
  if (!isPlainObject(canonical)) {
    return { status: 'skip', reason: 'invalid-text' }
  }
  if (
    typeof canonical.kind !== 'string' ||
    !ELIGIBLE_KINDS.includes(canonical.kind)
  ) {
    return { status: 'skip', reason: 'unsupported-kind' }
  }
  if (hasOwn(block, 'structuredContent')) {
    if (
      !isPlainObject(block.structuredContent) ||
      !equivalentJsonValue(canonical, block.structuredContent)
    ) {
      return { status: 'skip', reason: 'structured-mismatch' }
    }
  }
  const decision = projectInspection(canonical.kind, canonical, text)
  if (decision.action !== 'replace') {
    return {
      status: 'skip',
      reason: `toon-keep:${typeof decision.reason === 'string' ? decision.reason : 'unknown'}`,
    }
  }
  return {
    status: 'replace',
    kind: canonical.kind,
    text: decision.text,
    inputBytes: decision.inputBytes,
    outputBytes: decision.outputBytes,
  }
}

/**
 * Apply the adapter to one disposable outgoing request copy.
 *
 * @param {{
 *   request: unknown,
 *   hook: unknown,
 *   config: {enabled?: boolean, approvedServers?: Array<{name:string,version:string,identity:string}>},
 * }} input
 * @returns {{
 *   request: unknown,
 *   changed: boolean,
 *   decision: {
 *     action: 'keep'|'replace'|'already-projected',
 *     reason: string,
 *     replacedBlocks?: number,
 *     kind?: string,
 *     inputBytes?: number,
 *     outputBytes?: number,
 *   },
 * }}
 */
export function applyContextHook(input) {
  if (!isPlainObject(input)) return passThrough(undefined, 'invalid-input')
  const { request, hook, config } = input
  if (!isPlainObject(request) || !Array.isArray(request.messages)) {
    return passThrough(request, 'invalid-request')
  }
  if (!isPlainObject(config)) return passThrough(request, 'disabled')
  if (!hasOwn(config, 'enabled')) return passThrough(request, 'disabled')
  if (config.enabled !== true) {
    return passThrough(request, config.enabled === false ? 'disabled' : 'invalid-config')
  }
  const approvedServers = validApprovedServers(config.approvedServers)
  if (approvedServers === null) {
    return passThrough(request, 'invalid-config')
  }

  if (!isPlainObject(hook)) return passThrough(request, 'invalid-hook')
  if (hook.kind !== SUPPORTED_HOOK_KIND) {
    if (SKIPPED_HOOK_KINDS.includes(hook.kind)) {
      return passThrough(request, `hook-skipped:${hook.kind}`)
    }
    return passThrough(request, 'unsupported-hook-kind')
  }
  if (hook.hookVersion !== SUPPORTED_HOOK_VERSION) {
    return passThrough(request, 'unsupported-hook-version')
  }
  if (!matchesQualification(hook)) {
    return passThrough(request, 'unqualified-host')
  }
  if (hook.cancelled === true) return passThrough(request, 'cancelled')
  if (request.cancelled === true) return passThrough(request, 'cancelled')

  const stage = request.stage
  if (stage === 'compaction') return passThrough(request, 'compaction-skipped')
  if (!ALLOWED_CONTINUATION_STAGES.includes(stage)) {
    return passThrough(request, 'unsupported-stage')
  }
  if (!isGeneration(hook.generation) || !isGeneration(request.generation)) {
    return passThrough(request, 'missing-generation')
  }
  if (hook.generation !== request.generation) {
    return passThrough(request, 'generation-mismatch')
  }

  const server = hook.server
  if (!isPlainObject(server)) return passThrough(request, 'malformed-server')
  if (
    !isNonEmptyString(server.name) ||
    !isNonEmptyString(server.version) ||
    !isNonEmptyString(server.identity)
  ) {
    return passThrough(request, 'malformed-server')
  }
  const trusted = approvedServers.some(
    (entry) =>
      entry.name === server.name &&
      entry.version === server.version &&
      entry.identity === server.identity,
  )
  if (!trusted) return passThrough(request, 'untrusted-server')

  const call = hook.call
  if (!isPlainObject(call)) return passThrough(request, 'missing-call-attribution')
  if (
    !isNonEmptyString(call.toolCallId) ||
    !isNonEmptyString(call.originRequestId) ||
    !isNonEmptyString(call.toolName)
  ) {
    return passThrough(request, 'missing-call-attribution')
  }
  if (call.status === 'cancelled') return passThrough(request, 'cancelled')
  if (call.status !== undefined && call.status !== 'success') {
    return passThrough(request, 'ineligible-call-status')
  }
  if (call.toolName !== ELIGIBLE_TOOL_NAME) {
    return passThrough(request, 'ineligible-tool')
  }

  let cloned
  try {
    cloned = structuredClone(request)
  } catch {
    return passThrough(request, 'non-cloneable-request')
  }
  if (!isPlainObject(cloned) || !Array.isArray(cloned.messages)) {
    return passThrough(request, 'non-cloneable-request')
  }

  const origins = collectOrigins(cloned.messages, server, call)
  if (origins.length === 0) return passThrough(request, 'missing-origin')
  if (origins.length > 1) return passThrough(request, 'ambiguous-origin')

  const results = collectResults(cloned.messages, server, call)
  if (results.length === 0) return passThrough(request, 'missing-result')

  let replacedBlocks = 0
  let sawAlreadyProjected = false
  let firstSkipReason = null
  let lastKind = null
  let totalInputBytes = 0
  let totalOutputBytes = 0

  for (const block of results) {
    const outcome = decideBlock(block)
    if (outcome.status === 'already-projected') {
      sawAlreadyProjected = true
      continue
    }
    if (outcome.status !== 'replace') {
      if (firstSkipReason === null) {
        firstSkipReason = outcome.reason
      }
      continue
    }
    const textBlock = { ...block.content[0], text: outcome.text }
    block.content = [textBlock]
    if (hasOwn(block, 'structuredContent')) {
      delete block.structuredContent
    }
    replacedBlocks += 1
    lastKind = outcome.kind
    totalInputBytes += outcome.inputBytes
    totalOutputBytes += outcome.outputBytes
  }

  if (replacedBlocks > 0) {
    return {
      request: cloned,
      changed: true,
      decision: {
        action: 'replace',
        reason: 'projected',
        replacedBlocks,
        kind: lastKind,
        inputBytes: totalInputBytes,
        outputBytes: totalOutputBytes,
      },
    }
  }
  if (sawAlreadyProjected) {
    return {
      request,
      changed: false,
      decision: {
        action: 'already-projected',
        reason: 'already-projected',
      },
    }
  }
  return passThrough(request, firstSkipReason ?? 'no-eligible-result')
}
