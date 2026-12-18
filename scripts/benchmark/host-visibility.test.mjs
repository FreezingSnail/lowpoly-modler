import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  HOST_VISIBILITY_REPORT_VERSION,
  HOST_VISIBILITY_SCHEMA_VERSION,
  buildHostVisibilityReport,
  formatHostVisibilityReport,
  sanitizeHostVisibilityResult,
} from './event-recorder.mjs'
import {
  computeUnknownAspects,
  sanitizeHostVisibilityResult as sanitizeSchemaResult,
} from './host-visibility-schema.mjs'
import {
  DIAGNOSTIC_TOOL,
  PROBE_VERSION,
  SIMULATED_HOST_SHAPES,
  STRUCTURED_MARKER,
  TEXT_MARKER,
  analyzeModelRequest,
  buildOpenCodeDisposition,
  createDiagnosticFixture,
  runHostVisibilityProbe,
  sha256Hex,
} from './host-visibility-probe.mjs'
import {
  ModelSinkError,
  sendModelRequest,
  startModelSink,
} from './local-model-sink.mjs'

const SECRET_PROMPT = 'SECRET-PROMPT-DO-NOT-STORE-4d91'
const SECRET_TOKEN = 'sk-live-secret-token-xyz-991'
const SECRET_PATH = '/Users/example-private/project.lowpoly'

function rowByClient(report, client) {
  const row = report.hosts.find((entry) => entry.client === client)
  if (row === undefined) throw new Error(`missing host row: ${client}`)
  return row
}

function provenance(suffix = '1') {
  return {
    serverIdentity: `server-identity-${suffix}`,
    toolCallId: `call-${suffix}`,
    originRequestId: `mcp-request-${suffix}`,
  }
}

function toolResultBlock({
  serverIdentity = 'server-identity-1',
  toolCallId = 'call-1',
  originRequestId = 'mcp-request-1',
  content = [{ type: 'text', text: `diagnostic ${TEXT_MARKER}` }],
  structuredContent = { kind: 'visibility_diagnostic', marker: STRUCTURED_MARKER },
  withProvenance = true,
} = {}) {
  const block = {
    type: 'tool_result',
    toolCallId,
    toolName: DIAGNOSTIC_TOOL,
  }
  if (withProvenance) {
    block.provenance = { serverIdentity, toolCallId, originRequestId }
  }
  if (content !== undefined) block.content = content
  if (structuredContent !== undefined) block.structuredContent = structuredContent
  return block
}

function modelRequest({ blocks = [], tools = [], stage = 'firstContinuation' } = {}) {
  return {
    requestId: 'req-test',
    stage,
    model: 'diagnostic-fixture-model',
    tools,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'synthetic continuation' }] },
      ...blocks.map((block) => ({
        role: 'user',
        content: [block],
      })),
    ],
  }
}

function unknownStage() {
  return { status: 'unknown', text: null, structured: null, total: null }
}

describe('controlled local model sink', () => {
  it('binds loopback only, replies deterministically and retains no payload or headers', async () => {
    let observed = 0
    let sawSecretTransiently = false
    const sink = await startModelSink({
      onRequest: (parsed) => {
        observed += 1
        if (JSON.stringify(parsed).includes(SECRET_TOKEN)) sawSecretTransiently = true
      },
    })
    try {
      expect(sink.host).toBe('127.0.0.1')
      expect(sink.url).toBe(`http://127.0.0.1:${sink.port}/v1/model-request`)
      const reply = await sendModelRequest(sink.url, { marker: 'transient-only' })
      expect(reply).toEqual({ ok: true, nextAction: 'continue' })
      const secretReply = await sendModelRequest(sink.url, {
        prompt: SECRET_PROMPT,
        token: SECRET_TOKEN,
        path: SECRET_PATH,
      })
      expect(secretReply).toEqual({ ok: true, nextAction: 'continue' })
      expect(JSON.stringify(secretReply)).not.toContain(SECRET_TOKEN)
      expect(observed).toBe(2)
      expect(sawSecretTransiently).toBe(true)
      expect(sink.stats()).toMatchObject({ requests: 2, rejected: 0, handlerErrors: 0 })
      const statsText = JSON.stringify(sink.stats())
      expect(statsText).not.toContain('transient-only')
      expect(statsText).not.toContain(SECRET_PROMPT)
      expect(statsText).not.toContain(SECRET_TOKEN)
      expect(statsText).not.toContain(SECRET_PATH)
    } finally {
      await sink.close()
    }
  })

  it('rejects non-loopback sink URLs without making a request', async () => {
    await expect(
      sendModelRequest('http://192.0.2.1:1234/v1/model-request', { prompt: SECRET_PROMPT }),
    ).rejects.toThrowError(ModelSinkError)
    await expect(
      sendModelRequest('https://127.0.0.1:1234/v1/model-request', {}),
    ).rejects.toThrowError(ModelSinkError)
  })
})

describe('simulated host visibility matrix', () => {
  let probe

  beforeAll(async () => {
    probe = await runHostVisibilityProbe()
  }, 60000)

  it('emits versioned aggregate report rows and canonical digests only', () => {
    expect(probe.schemaVersion).toBe(1)
    expect(probe.probeVersion).toBe(PROBE_VERSION)
    expect(probe.report.schemaVersion).toBe(HOST_VISIBILITY_SCHEMA_VERSION)
    expect(probe.report.reportVersion).toBe(HOST_VISIBILITY_REPORT_VERSION)
    expect(probe.report.hosts).toHaveLength(Object.keys(SIMULATED_HOST_SHAPES).length)
    expect(probe.sink).toMatchObject({
      bind: '127.0.0.1',
      requests: 21,
      rejected: 0,
      handlerErrors: 0,
    })
    expect(probe.canonical.allUntouched).toBe(true)
    for (const entry of Object.values(probe.canonical.shapes)) {
      expect(entry.untouched).toBe(true)
      expect(entry.resultSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(entry.historySha256).toMatch(/^[0-9a-f]{64}$/)
    }
    const serialized = JSON.stringify(probe)
    expect(serialized).not.toContain(TEXT_MARKER)
    expect(serialized).not.toContain(STRUCTURED_MARKER)
    expect(serialized).not.toMatch(/\/(Users|home|private|var|tmp)\//)
    expect(serialized).not.toContain(SECRET_PROMPT)
    expect(serialized).not.toContain(SECRET_TOKEN)
  })

  it('classifies text-only channel, catalog and history copies', () => {
    const row = rowByClient(probe.report, 'simulated-text-only-host')
    expect(row).toMatchObject({
      schemaVersion: 1,
      version: '1.0.0',
      adapterVersion: PROBE_VERSION,
      isolatedRequestSupport: 'supported',
      serverAttribution: 'trusted-call-identity',
      channelVisibility: { text: true, structured: false, classification: 'text' },
      copiesPerCall: { text: 1, structured: 0, total: 1 },
      toolDiscovery: {
        mode: 'eager',
        catalogVisible: true,
        deferredDiscovery: false,
        toolsListed: 1,
      },
      observationLayer: 'outgoing-model-request-observed',
      evidenceSource: 'local-sink',
      unknown: [],
    })
    expect(row.history).toEqual({
      firstContinuation: { status: 'observed', text: 1, structured: 0, total: 1 },
      subsequentTurn: { status: 'observed', text: 1, structured: 0, total: 1 },
      compaction: { status: 'observed', text: 0, structured: 0, total: 0 },
    })
  })

  it('classifies structured-only, both and neither channels', () => {
    const structuredOnly = rowByClient(probe.report, 'simulated-structured-only-host')
    expect(structuredOnly.channelVisibility).toEqual({
      text: false,
      structured: true,
      classification: 'structured',
    })
    expect(structuredOnly.copiesPerCall).toEqual({ text: 0, structured: 1, total: 1 })

    const both = rowByClient(probe.report, 'simulated-both-channel-host')
    expect(both.channelVisibility).toEqual({
      text: true,
      structured: true,
      classification: 'both',
    })
    expect(both.copiesPerCall).toEqual({ text: 1, structured: 1, total: 2 })
    expect(both.history).toEqual({
      firstContinuation: { status: 'observed', text: 1, structured: 1, total: 2 },
      subsequentTurn: { status: 'observed', text: 1, structured: 1, total: 2 },
      compaction: { status: 'observed', text: 1, structured: 1, total: 2 },
    })

    const neither = rowByClient(probe.report, 'simulated-neither-host')
    expect(neither.channelVisibility).toEqual({
      text: false,
      structured: false,
      classification: 'neither',
    })
    expect(neither.copiesPerCall).toEqual({ text: 0, structured: 0, total: 0 })
    expect(neither.history.firstContinuation).toEqual({
      status: 'observed',
      text: 0,
      structured: 0,
      total: 0,
    })
    expect(neither.unknown).toEqual([])
  })

  it('detects deferred catalog discovery separately from channel visibility', () => {
    const row = rowByClient(probe.report, 'simulated-deferred-discovery-host')
    expect(row.toolDiscovery).toEqual({
      mode: 'deferred',
      catalogVisible: true,
      deferredDiscovery: true,
      toolsListed: 1,
    })
    expect(row.channelVisibility).toEqual({
      text: true,
      structured: false,
      classification: 'text',
    })
    expect(row.observationLayer).toBe('outgoing-model-request-observed')
  })

  it('keeps unknown and opaque hosts explicit instead of inferring visibility', () => {
    const opaque = rowByClient(probe.report, 'simulated-opaque-host')
    expect(opaque).toMatchObject({
      isolatedRequestSupport: 'unknown',
      serverAttribution: 'opaque',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      copiesPerCall: { text: null, structured: null, total: null },
      toolDiscovery: {
        mode: 'unknown',
        catalogVisible: null,
        deferredDiscovery: null,
        toolsListed: null,
      },
      observationLayer: 'outgoing-model-request-observed',
      evidenceSource: 'local-sink',
    })
    expect(opaque.history).toEqual({
      firstContinuation: unknownStage(),
      subsequentTurn: unknownStage(),
      compaction: unknownStage(),
    })
    expect(opaque.unknown).toEqual([
      'channel-visibility',
      'copies-per-call',
      'history',
      'isolated-request-support',
      'tool-discovery',
    ])

    const unknown = rowByClient(probe.report, 'simulated-unknown-host')
    expect(unknown).toMatchObject({
      serverAttribution: 'unknown',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      copiesPerCall: { text: null, structured: null, total: null },
      observationLayer: 'provider-unknown',
      evidenceSource: 'unavailable',
    })
    expect(unknown.unknown).toEqual([
      'channel-visibility',
      'copies-per-call',
      'history',
      'isolated-request-support',
      'outgoing-model-request',
      'server-attribution',
      'tool-discovery',
    ])
  })

  it('records hook-only evidence without claiming provider request observation', () => {
    const row = rowByClient(probe.report, 'simulated-hook-only-host')
    expect(row).toMatchObject({
      observationLayer: 'hook-visible',
      evidenceSource: 'hook-event',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      copiesPerCall: { text: null, structured: null, total: null },
    })
    expect(row.history).toEqual({
      firstContinuation: unknownStage(),
      subsequentTurn: unknownStage(),
      compaction: unknownStage(),
    })
    expect(row.unknown).toContain('outgoing-model-request')
    expect(row.observationLayer).not.toBe('outgoing-model-request-observed')
  })

  it('marks missing provenance unknown instead of matching marker text', () => {
    const row = rowByClient(probe.report, 'simulated-missing-provenance-host')
    expect(row).toMatchObject({
      serverAttribution: 'unavailable',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      copiesPerCall: { text: null, structured: null, total: null },
      observationLayer: 'outgoing-model-request-observed',
      evidenceSource: 'local-sink',
    })
    expect(row.history.firstContinuation.status).toBe('unknown')
    expect(row.unknown).toEqual([
      'channel-visibility',
      'copies-per-call',
      'history',
      'isolated-request-support',
    ])
  })

  it('keeps canonical machine result and history objects untouched', () => {
    const fixture = createDiagnosticFixture({
      callId: 'call-canonical-001',
      originRequestId: 'mcp-canonical-001',
    })
    const snapshot = structuredClone(fixture)
    const resultDigest = sha256Hex(JSON.stringify(fixture.result))
    const historyDigest = sha256Hex(JSON.stringify(fixture.history))
    // Host-shaped transforms act on disposable copies.
    const outgoing = structuredClone(fixture.result)
    outgoing.content[0].text = 'replaced-only-in-disposable-copy'
    outgoing.structuredContent = { marker: 'removed' }
    expect(fixture).toEqual(snapshot)
    expect(sha256Hex(JSON.stringify(fixture.result))).toBe(resultDigest)
    expect(sha256Hex(JSON.stringify(fixture.history))).toBe(historyDigest)
    expect(sha256Hex(JSON.stringify(snapshot.result))).toBe(resultDigest)
  })
})

describe('visibility correlation and classification', () => {
  it('correlates by trusted server identity and call identity with duplicate names', () => {
    const expected = provenance('1')
    const blockA = toolResultBlock()
    const blockB = toolResultBlock({
      serverIdentity: 'server-identity-other',
      toolCallId: 'call-other',
      originRequestId: 'mcp-request-other',
      content: [
        { type: 'text', text: `${TEXT_MARKER} ${TEXT_MARKER} ${TEXT_MARKER}` },
      ],
      structuredContent: {
        marker: `${STRUCTURED_MARKER} ${STRUCTURED_MARKER}`,
      },
    })
    const sameServerOtherCall = toolResultBlock({
      serverIdentity: expected.serverIdentity,
      toolCallId: 'call-different',
      originRequestId: expected.originRequestId,
      content: [{ type: 'text', text: `${TEXT_MARKER} ${TEXT_MARKER}` }],
      structuredContent: { marker: `${STRUCTURED_MARKER} ${STRUCTURED_MARKER}` },
    })
    const observation = analyzeModelRequest(
      modelRequest({ blocks: [blockB, sameServerOtherCall, blockA] }),
      expected,
    )
    expect(observation).toMatchObject({
      provenance: 'matched',
      matchedBlocks: 1,
      channelVisibility: { text: true, structured: true, classification: 'both' },
      counts: { text: 1, structured: 1, total: 2 },
      uncorrelatedMarkers: true,
    })
  })

  it('rejects missing or mismatched provenance instead of blind marker matching', () => {
    const expected = provenance('1')
    const missing = analyzeModelRequest(
      modelRequest({ blocks: [toolResultBlock({ withProvenance: false })] }),
      expected,
    )
    expect(missing).toMatchObject({
      provenance: 'missing',
      matchedBlocks: 0,
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      counts: { text: null, structured: null, total: null },
      uncorrelatedMarkers: true,
    })
    const mismatch = analyzeModelRequest(
      modelRequest({
        blocks: [
          toolResultBlock({
            serverIdentity: 'unexpected-server',
            toolCallId: expected.toolCallId,
            originRequestId: expected.originRequestId,
          }),
        ],
      }),
      expected,
    )
    expect(mismatch).toMatchObject({
      provenance: 'mismatch',
      matchedBlocks: 0,
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
    })
  })

  it('does not count markers in unrelated user prompt text or tool names', () => {
    const expected = provenance('1')
    const request = {
      stage: 'firstContinuation',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `${TEXT_MARKER} ${STRUCTURED_MARKER} ${DIAGNOSTIC_TOOL}`,
            },
          ],
        },
      ],
      tools: [],
    }
    const observation = analyzeModelRequest(request, expected)
    expect(observation).toMatchObject({
      provenance: 'absent',
      matchedBlocks: 0,
      channelVisibility: { text: false, structured: false, classification: 'neither' },
      counts: { text: 0, structured: 0, total: 0 },
    })
  })

  it('ignores truncated markers and keeps exact sentinel visibility', () => {
    const expected = provenance('1')
    const truncated = analyzeModelRequest(
      modelRequest({
        blocks: [
          toolResultBlock({
            content: [{ type: 'text', text: TEXT_MARKER.slice(0, -2) }],
            structuredContent: { marker: STRUCTURED_MARKER.slice(0, -3) },
          }),
        ],
      }),
      expected,
    )
    expect(truncated).toMatchObject({
      provenance: 'matched',
      matchedBlocks: 1,
      channelVisibility: { text: false, structured: false, classification: 'neither' },
      counts: { text: 0, structured: 0, total: 0 },
    })
    const oneTruncated = analyzeModelRequest(
      modelRequest({
        blocks: [
          toolResultBlock({
            content: [{ type: 'text', text: TEXT_MARKER.slice(0, -2) }],
            structuredContent: { marker: STRUCTURED_MARKER },
          }),
        ],
      }),
      expected,
    )
    expect(oneTruncated).toMatchObject({
      channelVisibility: { text: false, structured: true, classification: 'structured' },
      counts: { text: 0, structured: 1, total: 1 },
    })
  })

  it('ignores image blocks mixed with text and never counts markers in image data', () => {
    const expected = provenance('1')
    const observation = analyzeModelRequest(
      modelRequest({
        blocks: [
          toolResultBlock({
            content: [
              { type: 'image', mimeType: 'image/png', data: TEXT_MARKER },
              { type: 'text', text: `before ${TEXT_MARKER} after` },
              { type: 'image', mimeType: 'image/png', data: STRUCTURED_MARKER },
            ],
            structuredContent: null,
          }),
        ],
      }),
      expected,
    )
    expect(observation).toMatchObject({
      channelVisibility: { text: true, structured: false, classification: 'text' },
      counts: { text: 1, structured: 0, total: 1 },
    })
  })

  it('treats opaque requests as explicit unknown, not neither', () => {
    const observation = analyzeModelRequest(
      { stage: 'firstContinuation', opaque: true, sealed: 'opaque' },
      provenance('1'),
    )
    expect(observation).toMatchObject({
      opaque: true,
      provenance: 'opaque',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      counts: { text: null, structured: null, total: null },
      catalogVisible: null,
      toolsListed: null,
    })
  })

  it('catalogs duplicate names only for the trusted server identity', () => {
    const expected = provenance('1')
    const wrong = analyzeModelRequest(
      { stage: 'firstContinuation', messages: [], tools: [{ name: DIAGNOSTIC_TOOL, serverIdentity: 'other' }] },
      expected,
    )
    expect(wrong.catalogVisible).toBe(false)
    expect(wrong.toolsListed).toBe(1)
    const right = analyzeModelRequest(
      {
        stage: 'firstContinuation',
        messages: [],
        tools: [{ name: DIAGNOSTIC_TOOL, serverIdentity: expected.serverIdentity }],
      },
      expected,
    )
    expect(right.catalogVisible).toBe(true)
    expect(right.toolsListed).toBe(1)
  })
})

describe('versioned aggregate host visibility schema', () => {
  function validRow(overrides = {}) {
    const row = {
      schemaVersion: 1,
      client: 'synthetic-host',
      version: '1.0.0',
      adapterVersion: PROBE_VERSION,
      isolatedRequestSupport: 'supported',
      serverAttribution: 'trusted-call-identity',
      channelVisibility: { text: true, structured: false, classification: 'text' },
      copiesPerCall: { text: 1, structured: 0, total: 1 },
      history: {
        firstContinuation: { status: 'observed', text: 1, structured: 0, total: 1 },
        subsequentTurn: { status: 'observed', text: 1, structured: 0, total: 1 },
        compaction: { status: 'observed', text: 0, structured: 0, total: 0 },
      },
      toolDiscovery: {
        mode: 'eager',
        catalogVisible: true,
        deferredDiscovery: false,
        toolsListed: 1,
      },
      observationLayer: 'outgoing-model-request-observed',
      evidenceSource: 'local-sink',
      unknown: [],
      ...overrides,
    }
    if (overrides.unknown === undefined) {
      row.unknown = computeUnknownAspects(row)
    }
    return row
  }

  it('re-exports the schema through event-recorder without changing existing exports', () => {
    expect(typeof buildHostVisibilityReport).toBe('function')
    expect(typeof formatHostVisibilityReport).toBe('function')
    expect(typeof sanitizeHostVisibilityResult).toBe('function')
    expect(sanitizeHostVisibilityResult(validRow())).toMatchObject({
      schemaVersion: 1,
      client: 'synthetic-host',
      observationLayer: 'outgoing-model-request-observed',
    })
    const report = buildHostVisibilityReport([validRow()])
    expect(report).toMatchObject({
      schemaVersion: 1,
      reportVersion: 'host-visibility-v1',
      hosts: [{ client: 'synthetic-host' }],
    })
    const text = formatHostVisibilityReport(report)
    expect(text).toContain('hosts: 1')
    expect(text).toContain('host: synthetic-host@1.0.0')
    expect(text).not.toMatch(/\/(Users|home|private|var|tmp)\//)
  })

  it.each([
    ['prompt', { prompt: SECRET_PROMPT }],
    ['payload', { payload: SECRET_TOKEN }],
    ['message', { message: 'raw model message' }],
    ['private path field', { [SECRET_PATH]: 'value' }],
    ['api key', { apiKey: 'fake-api-key-value' }],
    ['token', { token: 'fake-token-value' }],
  ])('rejects forbidden field %s without echoing the value', (_label, extra) => {
    let caught
    try {
      const row = validRow()
      sanitizeHostVisibilityResult({ ...row, ...extra })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect(caught.message).toBe('invalid host visibility result')
    for (const value of Object.values(extra)) {
      expect(caught.message).not.toContain(String(value))
    }
  })

  it.each([
    ['credential-shaped client', { client: 'sk-live-secret-token' }],
    ['secret-word client', { client: 'secret-host' }],
    ['path-shaped version', { version: '/Users/x/1.0' }],
    ['credential-shaped adapter version', { adapterVersion: 'token-adapter' }],
    ['api-key client', { client: 'api-key-host' }],
  ])('rejects sensitive client/version value (%s)', (_label, override) => {
    expect(() => sanitizeHostVisibilityResult(validRow(override))).toThrowError(TypeError)
  })

  it.each([
    [
      'classification mismatch',
      {
        channelVisibility: { text: true, structured: true, classification: 'text' },
      },
    ],
    [
      'partial unknown channel classification',
      {
        channelVisibility: { text: true, structured: null, classification: 'text' },
        unknown: ['channel-visibility'],
      },
    ],
    ['copies total mismatch', { copiesPerCall: { text: 1, structured: 0, total: 2 } }],
    ['negative copies', { copiesPerCall: { text: -1, structured: 0, total: -1 } }],
    [
      'observed history with null counts',
      {
        history: {
          firstContinuation: { status: 'observed', text: null, structured: null, total: null },
          subsequentTurn: { status: 'observed', text: 1, structured: 0, total: 1 },
          compaction: { status: 'observed', text: 0, structured: 0, total: 0 },
        },
      },
    ],
    [
      'unknown history with counts',
      {
        history: {
          firstContinuation: { status: 'unknown', text: 1, structured: 0, total: 1 },
          subsequentTurn: { status: 'observed', text: 1, structured: 0, total: 1 },
          compaction: { status: 'observed', text: 0, structured: 0, total: 0 },
        },
      },
    ],
    [
      'deferred discovery flag false',
      {
        toolDiscovery: {
          mode: 'deferred',
          catalogVisible: true,
          deferredDiscovery: false,
          toolsListed: 1,
        },
      },
    ],
    [
      'unknown tool discovery with values',
      {
        toolDiscovery: {
          mode: 'unknown',
          catalogVisible: true,
          deferredDiscovery: false,
          toolsListed: 1,
        },
      },
    ],
    [
      'unknown list missing an aspect',
      { isolatedRequestSupport: 'unknown', unknown: [] },
    ],
    [
      'hook event claiming outgoing model request',
      {
        observationLayer: 'outgoing-model-request-observed',
        evidenceSource: 'hook-event',
      },
    ],
    [
      'hook event claiming channel visibility',
      {
        observationLayer: 'hook-visible',
        evidenceSource: 'hook-event',
        channelVisibility: { text: false, structured: false, classification: 'neither' },
        copiesPerCall: { text: 0, structured: 0, total: 0 },
        history: {
          firstContinuation: { status: 'observed', text: 0, structured: 0, total: 0 },
          subsequentTurn: { status: 'observed', text: 0, structured: 0, total: 0 },
          compaction: { status: 'observed', text: 0, structured: 0, total: 0 },
        },
      },
    ],
    [
      'local sink claiming provider unknown',
      { observationLayer: 'provider-unknown', evidenceSource: 'local-sink' },
    ],
    [
      'provider unknown claiming visible channel',
      {
        observationLayer: 'provider-unknown',
        evidenceSource: 'unavailable',
      },
    ],
  ])('rejects inconsistent row (%s)', (_label, override) => {
    const row = validRow(override)
    if (override.unknown === undefined) row.unknown = computeUnknownAspects(row)
    expect(() => sanitizeSchemaResult(row)).toThrowError(TypeError)
  })

  it('requires exact allowlisted unknown aspects and hook-only row is valid only as unknown', () => {
    const hookRow = {
      schemaVersion: 1,
      client: 'synthetic-hook-host',
      version: '1.0.0',
      adapterVersion: PROBE_VERSION,
      isolatedRequestSupport: 'unknown',
      serverAttribution: 'unknown',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      copiesPerCall: { text: null, structured: null, total: null },
      history: {
        firstContinuation: unknownStage(),
        subsequentTurn: unknownStage(),
        compaction: unknownStage(),
      },
      toolDiscovery: {
        mode: 'unknown',
        catalogVisible: null,
        deferredDiscovery: null,
        toolsListed: null,
      },
      observationLayer: 'hook-visible',
      evidenceSource: 'hook-event',
      unknown: [],
    }
    hookRow.unknown = computeUnknownAspects(hookRow)
    expect(sanitizeHostVisibilityResult(hookRow)).toEqual(hookRow)
    expect(() =>
      sanitizeHostVisibilityResult({
        ...hookRow,
        observationLayer: 'outgoing-model-request-observed',
      }),
    ).toThrowError(TypeError)
  })
})

describe('OpenCode v2.5.1 disposition', () => {
  it('documents the exact unsupported isolated per-result boundary with explicit unknown visibility', () => {
    const result = buildOpenCodeDisposition({ version: '2.5.1' })
    expect(result.disposition).toMatchObject({
      client: 'opencode',
      version: '2.5.1',
      verifiedVersion: true,
      status: 'unsupported',
      capability:
        'isolated-per-MCP-result-context-copy-with-trusted-server-and-call-provenance',
      observationLayer: 'provider-unknown',
    })
    expect(result.disposition.notes.join(' ')).toContain('session.hook("context")')
    expect(result.disposition.notes.join(' ')).toContain('providerID')
    expect(result.capabilityRow).toMatchObject({
      client: 'opencode',
      version: '2.5.1',
      adapterVersion: null,
      isolatedRequestSupport: 'unknown',
      serverAttribution: 'unknown',
      channelVisibility: { text: null, structured: null, classification: 'unknown' },
      copiesPerCall: { text: null, structured: null, total: null },
      observationLayer: 'provider-unknown',
      evidenceSource: 'unavailable',
    })
    expect(result.capabilityRow.history).toEqual({
      firstContinuation: unknownStage(),
      subsequentTurn: unknownStage(),
      compaction: unknownStage(),
    })
    expect(result.capabilityRow.unknown).toEqual([
      'channel-visibility',
      'copies-per-call',
      'history',
      'isolated-request-support',
      'outgoing-model-request',
      'server-attribution',
      'tool-discovery',
    ])
    expect(sanitizeHostVisibilityResult(result.capabilityRow)).toEqual(
      result.capabilityRow,
    )
    const serialized = JSON.stringify(result)
    expect(serialized).not.toMatch(/\/(Users|home|private|var|tmp)\//)
    expect(serialized).not.toContain(SECRET_TOKEN)
    expect(serialized).not.toContain(SECRET_PROMPT)
  })
})

afterAll(() => {
  // No shared state; suites close their own sinks.
})
