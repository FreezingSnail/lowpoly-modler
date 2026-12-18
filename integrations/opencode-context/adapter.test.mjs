import { mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  ELIGIBLE_TOOL_NAME,
  OPENCODE_CONTEXT_ADAPTER_VERSION,
  SUPPORTED_HOOK_VERSION,
  VERIFIED_HOST_QUALIFICATION,
  applyContextHook,
} from './adapter.mjs'
import {
  decodeProjectedInspection,
  structuralEqual,
} from '../../scripts/benchmark/toon-adapter.mjs'
import {
  createSyntheticInspectionResult,
  createSyntheticServer,
  createSyntheticV2Host,
  digestValue,
  observeOutgoingRequest,
  sendHookRequestToSink,
  sha256Hex,
} from './synthetic-host.mjs'
import {
  MODEL_SINK_BIND,
  sendModelRequest,
  startModelSink,
} from '../../scripts/benchmark/local-model-sink.mjs'
import {
  disable,
  enable,
  getStatus,
  loadRuntimeConfig,
  remove,
} from './state.mjs'

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url))
const TEST_CALL = 'call-synthetic-001'
const TEST_ORIGIN = 'mcp-synthetic-001'

const profiles = []

function makeProfile() {
  const dir = mkdtempSync(join(TEST_DIR, '.test-profile-'))
  profiles.push(dir)
  return dir
}

afterEach(() => {
  while (profiles.length > 0) {
    const dir = profiles.pop()
    rmSync(dir, { recursive: true, force: true })
  }
})

function enabledConfig(server, extraServers = []) {
  return {
    enabled: true,
    approvedServers: [server, ...extraServers],
  }
}

function setupHost({
  server = createSyntheticServer(),
  kind = 'faces',
  result = null,
  hostOptions = {},
  callId = TEST_CALL,
  originRequestId = TEST_ORIGIN,
} = {}) {
  const host = createSyntheticV2Host({ server, ...hostOptions })
  const storedResult =
    result === null ? createSyntheticInspectionResult(kind) : result
  const block = host.appendToolExchange({
    callId,
    originRequestId,
    result: storedResult,
  })
  const hook = host.createHook({ callId, originRequestId })
  const expected = {
    serverIdentity: server.identity,
    toolCallId: callId,
    originRequestId,
  }
  return { server, host, block, hook, expected }
}

function singleResultBlock(request) {
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_result' && block.toolCallId === TEST_CALL) {
        return block
      }
    }
  }
  return null
}

function findBlockByCall(request, callId) {
  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'tool_result' && block.toolCallId === callId) {
        return block
      }
    }
  }
  return null
}

describe('opencode-context adapter gating and pass-through', () => {
  it('is disabled by default and refuses malformed config or input', () => {
    const { server, host, hook } = setupHost()
    const request = host.buildRequest()
    const cases = [
      { input: null, reason: 'invalid-input' },
      { input: { request, hook }, reason: 'disabled' },
      {
        input: { request, hook, config: { enabled: false, approvedServers: [server] } },
        reason: 'disabled',
      },
      {
        input: { request, hook, config: { enabled: 'yes', approvedServers: [server] } },
        reason: 'invalid-config',
      },
      {
        input: { request, hook, config: { enabled: true, approvedServers: [] } },
        reason: 'invalid-config',
      },
      {
        input: {
          request,
          hook,
          config: { enabled: true, approvedServers: [{ name: 'x' }] },
        },
        reason: 'invalid-config',
      },
    ]
    for (const entry of cases) {
      const result = applyContextHook(entry.input)
      expect(result.changed).toBe(false)
      expect(result.decision.reason).toBe(entry.reason)
      if (entry.input && entry.input.request) {
        expect(result.request).toBe(entry.input.request)
      }
    }
    const malformedRequest = applyContextHook({
      request: { messages: 'not-array' },
      hook,
      config: enabledConfig(server),
    })
    expect(malformedRequest.changed).toBe(false)
    expect(malformedRequest.decision.reason).toBe('invalid-request')
  })

  it('passes through unsupported hook versions, hosts, kinds and unverified flags unchanged', () => {
    const { server, host, hook } = setupHost()
    const request = host.buildRequest()
    const config = enabledConfig(server)
    const variants = [
      [{ hookVersion: 'v1' }, 'unsupported-hook-version'],
      [{ hookVersion: 'v3' }, 'unsupported-hook-version'],
      [{ hookVersion: undefined }, 'unsupported-hook-version'],
      [{ verified: false }, 'unqualified-host'],
      [{ qualificationId: 'other' }, 'unqualified-host'],
      [{ capability: 'raw-http-request-only' }, 'unqualified-host'],
      [{ isolatedRequestSupport: 'unknown' }, 'unqualified-host'],
      [{ version: '2.5.1' }, 'unqualified-host'],
      [{ host: { name: `${VERIFIED_HOST_QUALIFICATION.host}-lookalike`, version: '1.0.0' } }, 'unqualified-host'],
      [{ host: { name: VERIFIED_HOST_QUALIFICATION.host, version: '2.0.0' } }, 'unqualified-host'],
      [{ kind: 'compaction' }, 'hook-skipped:compaction'],
      [{ kind: 'generate' }, 'hook-skipped:generate'],
      [{ kind: 'title' }, 'hook-skipped:title'],
      [{ kind: 'retry' }, 'hook-skipped:retry'],
      [{ kind: 'unknown' }, 'unsupported-hook-kind'],
    ]
    for (const [overrides, reason] of variants) {
      const mutated = { ...hook, ...overrides }
      const result = applyContextHook({ request, hook: mutated, config })
      expect(result.changed).toBe(false)
      expect(result.request).toBe(request)
      expect(result.decision.reason).toBe(reason)
    }
  })

  it('passes through unsupported stages, compaction, generation mismatch and cancellation', () => {
    const { server, host, hook } = setupHost()
    const config = enabledConfig(server)
    const cases = [
      [{ stage: 'compaction' }, hook, 'compaction-skipped'],
      [{ stage: 'generate' }, hook, 'unsupported-stage'],
      [{ stage: 'title' }, hook, 'unsupported-stage'],
      [{ stage: null }, hook, 'unsupported-stage'],
      [{ generation: 'other-generation' }, hook, 'generation-mismatch'],
      [{ generation: null }, hook, 'missing-generation'],
      [{ generation: 'generation-synthetic-1' }, { ...hook, generation: undefined }, 'missing-generation'],
      [{ cancelled: true }, hook, 'cancelled'],
      [{}, { ...hook, cancelled: true }, 'cancelled'],
      [{}, { ...hook, call: { ...hook.call, status: 'cancelled' } }, 'cancelled'],
      [{}, { ...hook, call: { ...hook.call, status: 'error' } }, 'ineligible-call-status'],
    ]
    for (const [requestOverrides, mutatedHook, reason] of cases) {
      const request = host.buildRequest(requestOverrides)
      const result = applyContextHook({ request, hook: mutatedHook, config })
      expect(result.changed).toBe(false)
      expect(result.request).toBe(request)
      expect(result.decision.reason).toBe(reason)
    }
  })

  it('requires trusted server identity, matching origin, call attribution and a result', () => {
    const { server, host, hook } = setupHost()
    const request = host.buildRequest()
    const config = enabledConfig(server)
    const lookalike = { ...server, identity: sha256Hex('lookalike-server') }
    const cases = [
      [{ ...hook, server: undefined }, config, 'malformed-server'],
      [{ ...hook, server: { ...server, identity: '' } }, config, 'malformed-server'],
      [{ ...hook, server: lookalike }, config, 'untrusted-server'],
      [{ ...hook, server: { ...server, name: 'other_modler' } }, config, 'untrusted-server'],
      [{ ...hook, call: undefined }, config, 'missing-call-attribution'],
      [{ ...hook, call: { toolCallId: '', originRequestId: TEST_ORIGIN, toolName: ELIGIBLE_TOOL_NAME } }, config, 'missing-call-attribution'],
      [{ ...hook, call: { toolCallId: TEST_CALL, originRequestId: TEST_ORIGIN, toolName: 'edit_batch' } }, config, 'ineligible-tool'],
      [{ ...hook, call: { ...hook.call, toolCallId: 'other-call' } }, config, 'missing-origin'],
      [{ ...hook, call: { ...hook.call, originRequestId: 'other-origin' } }, config, 'missing-result'],
    ]
    for (const [mutatedHook, mutatedConfig, reason] of cases) {
      const result = applyContextHook({
        request,
        hook: mutatedHook,
        config: mutatedConfig,
      })
      expect(result.changed).toBe(false)
      expect(result.request).toBe(request)
      expect(result.decision.reason).toBe(reason)
    }
  })
})

describe('eligible projection and preservation', () => {
  it('projects a continuation to exactly one labeled TOON copy for faces with color and paging', () => {
    const server = createSyntheticServer()
    const nextCursor = { revision: 7, offset: 6 }
    const host = createSyntheticV2Host({ server })
    const storedResult = createSyntheticInspectionResult('faces', { nextCursor })
    const storedBlock = host.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      result: storedResult,
    })
    const hook = host.createHook({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    })
    const request = host.buildRequest({
      tools: [
        {
          name: 'inspect_scene',
          serverIdentity: server.identity,
          permissions: { read: true, write: false },
        },
      ],
      permissions: { edit: false, write: false, tools: ['inspect_scene'] },
      extraMessages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'unrelated chat JSON {"kind":"summary"}' }],
        },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'keep assistant text' }],
        },
      ],
    })
    const requestBefore = structuredClone(request)
    const transcriptBefore = host.storedTranscriptDigest()
    const stdioBefore = digestValue(storedBlock)
    const resultBefore = digestValue(storedResult)

    const result = applyContextHook({
      request,
      hook,
      config: enabledConfig(server),
    })
    expect(result.changed).toBe(true)
    expect(result.decision).toMatchObject({
      action: 'replace',
      reason: 'projected',
      replacedBlocks: 1,
      kind: 'faces',
    })
    expect(result.decision.outputBytes).toBeLessThan(result.decision.inputBytes)

    // Original request, stored transcript, server stdio result untouched.
    expect(request).toEqual(requestBefore)
    expect(host.storedTranscriptDigest()).toBe(transcriptBefore)
    expect(digestValue(storedBlock)).toBe(stdioBefore)
    expect(digestValue(storedResult)).toBe(resultBefore)

    const block = singleResultBlock(result.request)
    expect(block.toolCallId).toBe(TEST_CALL)
    expect(block.toolName).toBe('inspect_scene')
    expect(block.provenance).toEqual(storedBlock.provenance)
    expect(block.content).toHaveLength(1)
    expect(block.content[0].type).toBe('text')
    expect(block.content[0].text.startsWith('TOON 4.4 (baseColor fields r,g,b,a in RGBA order)\n')).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(block, 'structuredContent')).toBe(false)
    expect(block.content[0].text).not.toContain('"kind"')
    expect(block.content[0].text).not.toContain('{"')
    const decoded = decodeProjectedInspection('faces', block.content[0].text)
    expect(structuralEqual(decoded, storedResult.structuredContent)).toBe(true)
    expect(decoded.nextCursor).toEqual(nextCursor)
    expect(decoded.scope).toEqual(storedResult.structuredContent.scope)

    // Unrelated content, roles, tools and permissions preserved.
    expect(result.request.messages.slice(0, 2)).toEqual(requestBefore.messages.slice(0, 2))
    expect(result.request.messages.slice(-2)).toEqual(requestBefore.messages.slice(-2))
    expect(result.request.tools).toEqual(requestBefore.tools)
    expect(result.request.permissions).toEqual(requestBefore.permissions)
    expect(result.request.client).toEqual(requestBefore.client)
    expect(result.request.stage).toBe(requestBefore.stage)
    expect(result.request.generation).toBe(requestBefore.generation)
  })

  it('projects summary and parts with plain labels and strict inverse equality', () => {
    for (const kind of ['summary', 'parts']) {
      const { server, host, hook, block: storedBlock } = setupHost({ kind })
      const request = host.buildRequest()
      const result = applyContextHook({
        request,
        hook,
        config: enabledConfig(server),
      })
      expect(result.changed).toBe(true)
      expect(result.decision.kind).toBe(kind)
      const block = singleResultBlock(result.request)
      expect(block.content[0].text.startsWith('TOON 4.4\n')).toBe(true)
      const decoded = decodeProjectedInspection(kind, block.content[0].text)
      expect(decoded.kind).toBe(kind)
      expect(structuralEqual(decoded, storedBlock.structuredContent)).toBe(true)
    }
  })

  it('is idempotent on repeated callbacks and repeated history passes', () => {
    const { server, host, hook } = setupHost()
    const config = enabledConfig(server)
    const request = host.buildRequest({ stage: 'firstContinuation' })
    const first = applyContextHook({ request, hook, config })
    expect(first.changed).toBe(true)

    const second = applyContextHook({
      request: first.request,
      hook,
      config,
    })
    expect(second.changed).toBe(false)
    expect(second.decision).toEqual({
      action: 'already-projected',
      reason: 'already-projected',
    })
    expect(second.request).toBe(first.request)
    expect(observeOutgoingRequest(second.request, {
      serverIdentity: server.identity,
      toolCallId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    })).toMatchObject({
      labelCount: 1,
      jsonTextCount: 0,
      structuredContentCount: 0,
      toolCallIdMatch: true,
    })

    // Stored history is still canonical; a second turn projects once again.
    const transcriptBefore = host.storedTranscriptDigest()
    const stored = host.storedTranscript()
    const storedBlock = findBlockByCall({ messages: stored }, TEST_CALL)
    expect(storedBlock.content[0].text).not.toContain('TOON 4.4')
    expect(storedBlock.structuredContent.kind).toBe('faces')
    const turn = host.buildRequest({
      stage: 'subsequentTurn',
      generation: host.generation,
    })
    const next = applyContextHook({ request: turn, hook, config })
    expect(next.changed).toBe(true)
    expect(host.storedTranscriptDigest()).toBe(transcriptBefore)
    const nextBlock = findBlockByCall(next.request, TEST_CALL)
    expect(nextBlock.content[0].text).toBe(first.request.messages.at(-1).content[0].content[0].text)
    expect(observeOutgoingRequest(next.request, {
      serverIdentity: server.identity,
      toolCallId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    }).labelCount).toBe(1)
  })

  it('preserves multiple servers, lookalike calls, lookalike IDs and writes untouched', () => {
    const server = createSyntheticServer()
    const lookalikeServer = {
      ...createSyntheticServer(),
      identity: sha256Hex('lookalike-server-identity'),
    }
    const host = createSyntheticV2Host({ server })
    host.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      result: createSyntheticInspectionResult('parts'),
    })
    host.appendToolExchange({
      callId: 'lookalike-call',
      originRequestId: 'mcp-lookalike',
      result: createSyntheticInspectionResult('summary'),
    })
    host.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      toolName: ELIGIBLE_TOOL_NAME,
      resultServer: lookalikeServer,
      result: createSyntheticInspectionResult('parts'),
    })
    host.appendToolExchange({
      callId: 'write-call-001',
      originRequestId: 'mcp-write-001',
      toolName: 'edit_batch',
      result: {
        content: [{ type: 'text', text: '{"ok":true,"kind":"summary"}' }],
        structuredContent: { ok: true, kind: 'summary' },
        isError: false,
      },
    })
    const request = host.buildRequest()
    const before = structuredClone(request)
    const result = applyContextHook({
      request,
      hook: host.createHook({
        callId: TEST_CALL,
        originRequestId: TEST_ORIGIN,
      }),
      config: enabledConfig(server),
    })
    expect(result.changed).toBe(true)
    expect(result.decision.replacedBlocks).toBe(1)
    const transformed = findBlockByCall(result.request, TEST_CALL)
    expect(transformed.provenance.serverIdentity).toBe(server.identity)
    expect(transformed.content[0].text.startsWith('TOON 4.4\n')).toBe(true)

    const lookalikeBlock = before.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find(
        (block) =>
          block.type === 'tool_result' &&
          block.provenance?.toolCallId === 'lookalike-call',
      )
    const currentLookalike = findBlockByCall(result.request, 'lookalike-call')
    expect(currentLookalike).toEqual(lookalikeBlock)

    const otherServerBlock = result.request.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find(
        (block) =>
          block.type === 'tool_result' &&
          block.provenance?.serverIdentity === lookalikeServer.identity,
      )
    expect(otherServerBlock.structuredContent).toBeDefined()
    expect(otherServerBlock.content[0].text.startsWith('{')).toBe(true)

    const writeBefore = before.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find(
        (block) =>
          block.type === 'tool_result' &&
          block.provenance?.toolCallId === 'write-call-001',
      )
    const writeAfter = findBlockByCall(result.request, 'write-call-001')
    expect(writeAfter).toEqual(writeBefore)

    const observation = observeOutgoingRequest(result.request, {
      serverIdentity: server.identity,
      toolCallId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    })
    expect(observation.labelCount).toBe(1)
    expect(observation.jsonTextCount).toBe(0)
    expect(observation.structuredContentCount).toBe(0)
  })

  it('skips errors, images, mixed roles, writes, unsupported kinds, mismatches and guard fallbacks', () => {
    const server = createSyntheticServer()
    const config = enabledConfig(server)
    const base = createSyntheticInspectionResult('faces')

    function requestWithMutatedResult(mutator) {
      const host = createSyntheticV2Host({ server })
      host.appendToolExchange({
        callId: TEST_CALL,
        originRequestId: TEST_ORIGIN,
        result: structuredClone(base),
      })
      const request = host.buildRequest()
      const block = findBlockByCall(request, TEST_CALL)
      mutator(block, request)
      return {
        request,
        hook: host.createHook({
          callId: TEST_CALL,
          originRequestId: TEST_ORIGIN,
        }),
      }
    }

    const cases = [
      [
        (block) => {
          block.isError = true
        },
        'error-result',
      ],
      [
        (block) => {
          block.content = [
            { type: 'text', text: JSON.stringify(base.structuredContent) },
            { type: 'image', data: 'c3ludGhldGlj', mimeType: 'image/png' },
          ]
        },
        'mixed-content',
      ],
      [
        (block) => {
          block.content = [{ type: 'image', data: 'c3ludGhldGlj', mimeType: 'image/png' }]
        },
        'mixed-content',
      ],
      [
        (block) => {
          block.structuredContent = { ...block.structuredContent, revision: 999 }
        },
        'structured-mismatch',
      ],
      [
        (block) => {
          block.content[0].text = JSON.stringify({ kind: 'changes', revision: 7 })
          block.structuredContent = { kind: 'changes', revision: 7 }
        },
        'unsupported-kind',
      ],
      [
        (block) => {
          block.content = [{ type: 'text', text: 'not json' }]
          delete block.structuredContent
        },
        'invalid-text',
      ],
      [
        (block) => {
          block.content[0].text = `TOON 4.4\n${block.content[0].text}`
        },
        'ambiguous-projected',
      ],
    ]
    for (const [mutator, reason] of cases) {
      const { request, hook } = requestWithMutatedResult(mutator)
      const result = applyContextHook({ request, hook, config })
      expect(result.changed).toBe(false)
      expect(result.request).toBe(request)
      expect(result.decision.reason).toBe(reason)
    }

    // C5 guard fallback: singleton page (< 4 rows) stays byte-identical JSON.
    const singleton = createSyntheticInspectionResult('parts')
    singleton.structuredContent.items = singleton.structuredContent.items.slice(0, 2)
    singleton.content[0].text = JSON.stringify(singleton.structuredContent)
    const singletonHost = createSyntheticV2Host({ server })
    singletonHost.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      result: singleton,
    })
    const singletonRequest = singletonHost.buildRequest()
    const singletonHook = singletonHost.createHook({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    })
    const fallback = applyContextHook({
      request: singletonRequest,
      hook: singletonHook,
      config,
    })
    expect(fallback.changed).toBe(false)
    expect(fallback.request).toBe(singletonRequest)
    expect(fallback.decision.reason).toBe('toon-keep:too-few-rows')

    // Non-eligible write tool passes through before touching anything.
    const writeHost = createSyntheticV2Host({ server })
    writeHost.appendToolExchange({
      callId: 'write-001',
      originRequestId: 'mcp-write-001',
      toolName: 'edit_batch',
      result: { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true } },
    })
    const writeRequest = writeHost.buildRequest()
    const writeResult = applyContextHook({
      request: writeRequest,
      hook: writeHost.createHook({
        callId: 'write-001',
        originRequestId: 'mcp-write-001',
        toolName: 'edit_batch',
      }),
      config,
    })
    expect(writeResult.changed).toBe(false)
    expect(writeResult.request).toBe(writeRequest)
    expect(writeResult.decision.reason).toBe('ineligible-tool')

    // A JSON-looking non-tool message never gets transformed.
    const host = createSyntheticV2Host({ server })
    host.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      result: structuredClone(base),
    })
    const request = host.buildRequest({
      extraMessages: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: JSON.stringify(base.structuredContent) }],
        },
      ],
    })
    const result = applyContextHook({
      request,
      hook: host.createHook({
        callId: TEST_CALL,
        originRequestId: TEST_ORIGIN,
      }),
      config,
    })
    expect(result.changed).toBe(true)
    expect(result.request.messages.at(-1)).toEqual(request.messages.at(-1))
  })

  it('projects machine-paged calls independently while preserving tool-call IDs and cursors', () => {
    const server = createSyntheticServer()
    const host = createSyntheticV2Host({ server })
    const pageOne = createSyntheticInspectionResult('faces', {
      nextCursor: { revision: 7, offset: 6 },
    })
    const pageTwo = createSyntheticInspectionResult('faces', { nextCursor: null })
    host.appendToolExchange({
      callId: 'page-1',
      originRequestId: 'mcp-page-1',
      result: pageOne,
    })
    host.appendToolExchange({
      callId: 'page-2',
      originRequestId: 'mcp-page-2',
      result: pageTwo,
    })
    const config = enabledConfig(server)
    const request = host.buildRequest()
    const first = applyContextHook({
      request,
      hook: host.createHook({
        callId: 'page-1',
        originRequestId: 'mcp-page-1',
      }),
      config,
    })
    expect(first.changed).toBe(true)
    expect(findBlockByCall(first.request, 'page-1').content[0].text.startsWith('TOON 4.4')).toBe(true)
    expect(findBlockByCall(first.request, 'page-2').content[0].text).toBe(
      JSON.stringify(pageTwo.structuredContent),
    )
    const second = applyContextHook({
      request: first.request,
      hook: host.createHook({
        callId: 'page-2',
        originRequestId: 'mcp-page-2',
      }),
      config,
    })
    expect(second.changed).toBe(true)
    const decodedOne = decodeProjectedInspection(
      'faces',
      findBlockByCall(second.request, 'page-1').content[0].text,
    )
    const decodedTwo = decodeProjectedInspection(
      'faces',
      findBlockByCall(second.request, 'page-2').content[0].text,
    )
    expect(decodedOne.nextCursor).toEqual({ revision: 7, offset: 6 })
    expect(decodedTwo.nextCursor).toBeNull()
    expect(findBlockByCall(second.request, 'page-1').toolCallId).toBe('page-1')
    expect(findBlockByCall(second.request, 'page-2').toolCallId).toBe('page-2')
  })
})

describe('synthetic V2 host and local model sink off/on', () => {
  it('compares off/on across continuations, repeated history, compaction and disable', async () => {
    const profileDir = makeProfile()
    const server = createSyntheticServer()
    const host = createSyntheticV2Host({ server })
    host.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      result: createSyntheticInspectionResult('faces'),
    })
    const hook = host.createHook({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    })
    const expected = {
      serverIdentity: server.identity,
      toolCallId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
    }
    const observations = []
    const sink = await startModelSink({
      onRequest: (parsed) => {
        observations.push(observeOutgoingRequest(parsed, expected))
      },
    })
    try {
      expect(sink.host).toBe(MODEL_SINK_BIND)
      const storedStdioBefore = digestValue(host.storedResultFor(expected).block)
      const transcriptBefore = host.storedTranscriptDigest()

      // Off: default disabled config passes original JSON channels.
      const offRequest = host.buildRequest({ requestId: 'req-off' })
      const off = await sendHookRequestToSink({
        sinkUrl: sink.url,
        host,
        request: offRequest,
        hook,
        config: { enabled: false, approvedServers: [server] },
        expected,
      })
      expect(off.changed).toBe(false)
      expect(off.decision.reason).toBe('disabled')
      expect(off.reply).toEqual({ ok: true, nextAction: 'continue' })
      expect(off.observation).toMatchObject({
        matchedBlocks: 1,
        labelCount: 0,
        jsonTextCount: 1,
        structuredContentCount: 1,
        toolCallIdMatch: true,
      })
      expect(off.outgoing).toBe(offRequest)
      expect(off.canonical.transcriptUntouched).toBe(true)
      expect(observations.at(-1)).toMatchObject({
        labelCount: 0,
        jsonTextCount: 1,
        structuredContentCount: 1,
      })

      // Manual explicit enable in an isolated profile.
      const enabledStatus = enable({
        profileDir,
        approvedServers: [server],
      })
      expect(enabledStatus.enabled).toBe(true)
      expect(enabledStatus.installed).toBe(true)
      expect(enabledStatus.production).toBe('off')
      expect(enabledStatus.opencode).toMatchObject({
        version: '2.5.1',
        status: 'unsupported',
      })
      const onConfig = loadRuntimeConfig({ profileDir })
      expect(onConfig).toEqual({ enabled: true, approvedServers: [server] })

      // On: first continuation carries one labeled result, no duplicate JSON.
      const onRequest = host.buildRequest({ requestId: 'req-on' })
      const on = await sendHookRequestToSink({
        sinkUrl: sink.url,
        host,
        request: onRequest,
        hook,
        config: onConfig,
        expected,
      })
      expect(on.changed).toBe(true)
      expect(on.decision).toMatchObject({
        action: 'replace',
        replacedBlocks: 1,
        kind: 'faces',
      })
      expect(on.observation).toMatchObject({
        matchedBlocks: 1,
        labelCount: 1,
        jsonTextCount: 0,
        structuredContentCount: 0,
        nonTextContent: 0,
        toolCallIdMatch: true,
      })
      expect(on.observation.toolCallIds).toEqual([TEST_CALL])
      expect(observations.at(-1)).toMatchObject({
        labelCount: 1,
        jsonTextCount: 0,
        structuredContentCount: 0,
      })
      const onBlock = findBlockByCall(on.outgoing, TEST_CALL)
      expect(onBlock.content).toHaveLength(1)
      expect(onBlock.content[0].text.startsWith('TOON 4.4 (baseColor fields r,g,b,a in RGBA order)\n')).toBe(true)
      expect(onBlock.provenance).toEqual({
        serverIdentity: server.identity,
        toolCallId: TEST_CALL,
        originRequestId: TEST_ORIGIN,
      })
      expect(on.canonical.transcriptUntouched).toBe(true)

      // Subsequent turn: repeated history projects the same content once.
      const turnRequest = host.buildRequest({
        requestId: 'req-turn',
        stage: 'subsequentTurn',
      })
      const turn = await sendHookRequestToSink({
        sinkUrl: sink.url,
        host,
        request: turnRequest,
        hook,
        config: onConfig,
        expected,
      })
      expect(turn.changed).toBe(true)
      expect(turn.observation).toMatchObject({
        labelCount: 1,
        jsonTextCount: 0,
        structuredContentCount: 0,
      })
      expect(findBlockByCall(turn.outgoing, TEST_CALL).content[0].text).toBe(
        onBlock.content[0].text,
      )

      // Repeated callback on already projected output is byte-identical.
      const repeated = await sendHookRequestToSink({
        sinkUrl: sink.url,
        host,
        request: on.outgoing,
        hook,
        config: onConfig,
        expected,
      })
      expect(repeated.changed).toBe(false)
      expect(repeated.decision).toEqual({
        action: 'already-projected',
        reason: 'already-projected',
      })
      expect(repeated.outgoing).toBe(on.outgoing)
      expect(repeated.observation).toMatchObject({
        labelCount: 1,
        jsonTextCount: 0,
        structuredContentCount: 0,
      })

      // Compaction and unrelated generation pass through unchanged.
      const compactionRequest = host.buildRequest({
        requestId: 'req-compaction',
        stage: 'compaction',
      })
      const compaction = await sendHookRequestToSink({
        sinkUrl: sink.url,
        host,
        request: compactionRequest,
        hook,
        config: onConfig,
        expected,
      })
      expect(compaction.changed).toBe(false)
      expect(compaction.decision.reason).toBe('compaction-skipped')
      expect(compaction.outgoing).toBe(compactionRequest)
      expect(compaction.observation).toMatchObject({
        labelCount: 0,
        jsonTextCount: 1,
        structuredContentCount: 1,
      })
      const generateRequest = host.buildRequest({
        requestId: 'req-generate',
        stage: 'firstContinuation',
      })
      const generate = applyContextHook({
        request: generateRequest,
        hook: { ...hook, kind: 'generate' },
        config: onConfig,
      })
      expect(generate.changed).toBe(false)
      expect(generate.request).toBe(generateRequest)
      expect(generate.decision.reason).toBe('hook-skipped:generate')

      // Disable keeps original JSON.
      const disabledStatus = disable({ profileDir })
      expect(disabledStatus.enabled).toBe(false)
      expect(disabledStatus.installed).toBe(true)
      expect(disabledStatus.production).toBe('off')
      const disabledConfig = loadRuntimeConfig({ profileDir })
      expect(disabledConfig).toEqual({ enabled: false, approvedServers: [] })
      const disabledRequest = host.buildRequest({ requestId: 'req-disabled' })
      const disabled = await sendHookRequestToSink({
        sinkUrl: sink.url,
        host,
        request: disabledRequest,
        hook,
        config: disabledConfig,
        expected,
      })
      expect(disabled.changed).toBe(false)
      expect(disabled.decision.reason).toBe('disabled')
      expect(disabled.observation).toMatchObject({
        labelCount: 0,
        jsonTextCount: 1,
        structuredContentCount: 1,
      })

      // Removal clears the explicit manifest; status returns to uninstalled.
      const removed = remove({ profileDir })
      expect(removed.removed).toBe(true)
      expect(removed.status).toMatchObject({
        installed: false,
        enabled: false,
        production: 'off',
      })
      expect(remove({ profileDir }).removed).toBe(false)

      // Canonical server result / stored transcript never changed.
      expect(host.storedTranscriptDigest()).toBe(transcriptBefore)
      expect(digestValue(host.storedResultFor(expected).block)).toBe(storedStdioBefore)
      expect(host.storedTranscript()).toEqual(host.storedTranscript())
      const storedBlock = host.storedResultFor(expected).block
      expect(storedBlock.structuredContent.kind).toBe('faces')
      expect(storedBlock.content[0].text).not.toContain('TOON 4.4')
      expect(JSON.stringify(observations)).not.toContain('Synthetic Painted Part')
      expect(JSON.stringify(observations)).not.toContain('part-synthetic-0-face-0')
    } finally {
      await sink.close()
    }
  })

  it('supports multiple trusted servers and leaves lookalike results unchanged through the sink', async () => {
    const profileDir = makeProfile()
    const primary = createSyntheticServer({ name: 'lowpoly_modler', version: 'compact-a' })
    const secondary = createSyntheticServer({ name: 'other_modler', version: 'compact-b' })
    const host = createSyntheticV2Host({ server: primary })
    host.appendToolExchange({
      callId: TEST_CALL,
      originRequestId: TEST_ORIGIN,
      result: createSyntheticInspectionResult('summary'),
    })
    host.appendToolExchange({
      callId: 'secondary-call',
      originRequestId: 'mcp-secondary',
      resultServer: secondary,
      result: createSyntheticInspectionResult('parts'),
    })
    enable({ profileDir, approvedServers: [primary, secondary] })
    const config = loadRuntimeConfig({ profileDir })
    expect(config.enabled).toBe(true)
    const observations = []
    const sink = await startModelSink({
      onRequest: (parsed) => {
        observations.push({
          primary: observeOutgoingRequest(parsed, {
            serverIdentity: primary.identity,
            toolCallId: TEST_CALL,
            originRequestId: TEST_ORIGIN,
          }),
          secondary: observeOutgoingRequest(parsed, {
            serverIdentity: secondary.identity,
            toolCallId: 'secondary-call',
            originRequestId: 'mcp-secondary',
          }),
        })
      },
    })
    try {
      const transcriptBefore = host.storedTranscriptDigest()
      const request = host.buildRequest({ requestId: 'req-multi' })
      const primaryApplied = applyContextHook({
        request,
        hook: host.createHook({
          callId: TEST_CALL,
          originRequestId: TEST_ORIGIN,
        }),
        config,
      })
      const secondaryApplied = applyContextHook({
        request: primaryApplied.request,
        hook: host.createHook({
          callId: 'secondary-call',
          originRequestId: 'mcp-secondary',
          server: secondary,
        }),
        config,
      })
      expect(primaryApplied.changed).toBe(true)
      expect(secondaryApplied.changed).toBe(true)
      expect(findBlockByCall(secondaryApplied.request, TEST_CALL).content[0].text.startsWith('TOON 4.4')).toBe(true)
      expect(findBlockByCall(secondaryApplied.request, 'secondary-call').content[0].text.startsWith('TOON 4.4')).toBe(true)
      await sendModelRequest(sink.url, secondaryApplied.request)
      expect(observations.at(-1).primary).toMatchObject({
        labelCount: 1,
        jsonTextCount: 0,
        structuredContentCount: 0,
      })
      expect(observations.at(-1).secondary).toMatchObject({
        labelCount: 1,
        jsonTextCount: 0,
        structuredContentCount: 0,
      })
      expect(host.storedTranscriptDigest()).toBe(transcriptBefore)
    } finally {
      await sink.close()
    }
  })

  it('keeps the adapter version constant exported for status/report wiring', () => {
    expect(OPENCODE_CONTEXT_ADAPTER_VERSION).toBe('opencode-context-adapter-c6-v1')
    expect(SUPPORTED_HOOK_VERSION).toBe('v2')
  })
})
