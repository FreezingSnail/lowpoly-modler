import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createBridgeServer } from './server.mjs'
import { openWebSocket } from './testWebSocket.mjs'
import {
  DEFAULT_CLI_URL,
  EXIT_BRIDGE,
  EXIT_OK,
  EXIT_STALE,
  EXIT_USAGE,
  buildBatch,
  normalizeCliEndpoint,
  parseArgs,
} from './cli.mjs'

const ORIGIN = 'http://localhost:5173'
const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const FIXTURES = new URL('./fixtures/', import.meta.url)
const fixture = (name) => fileURLToPath(new URL(name, FIXTURES))

const INSPECTION = {
  revision: 4,
  selection: {
    partIds: ['part-a'],
    groupIds: ['group-root'],
    faceIds: [],
  },
  groups: [],
  parts: [
    {
      id: 'part-a',
      name: 'Wall',
      parentGroupId: 'group-root',
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  ],
  faces: [],
}

let server
let base
let sockets

function track(socket) {
  sockets.push(socket)
  return socket
}

async function connectBrowser() {
  const socket = track(await openWebSocket(`${base}/browser`, { origin: ORIGIN }))
  const welcome = await socket.next()
  expect(welcome.type).toBe('welcome')
  const codeMessage = await socket.next()
  expect(codeMessage.type).toBe('pairing-code')
  return { socket, code: codeMessage.code, tabId: welcome.tabId }
}

function runCli(args, { env = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: {
        ...process.env,
        LOWPOLY_BRIDGE_QUIET: '1',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ code, stdout, stderr })
    })
    if (input === undefined) {
      child.stdin.end()
    } else {
      child.stdin.end(input)
    }
  })
}

function parseStdout(result) {
  return JSON.parse(result.stdout)
}

beforeEach(async () => {
  process.env.LOWPOLY_BRIDGE_QUIET = '1'
  sockets = []
  server = createBridgeServer({
    port: 0,
    allowedOrigins: [ORIGIN],
    pairingCodeTtlMs: 2_000,
    requestTimeoutMs: 5_000,
    authTimeoutMs: 2_000,
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 120_000,
  })
  const { port } = await server.listen()
  base = `ws://127.0.0.1:${port}`
})

afterEach(async () => {
  for (const socket of sockets) {
    socket.close()
  }
  sockets = []
  await server.close()
})

describe('CLI argument parsing', () => {
  it('defaults inspect to the loopback CLI endpoint', () => {
    const options = parseArgs(['inspect'])
    expect(options.command).toBe('inspect')
    expect(options.url).toBe(DEFAULT_CLI_URL)
    expect(options.timeoutMs).toBe(15_000)
    expect(options.pretty).toBe(false)
  })

  it('requires an explicit revision for apply', () => {
    expect(() => parseArgs(['apply'])).toThrowError(/requires --revision/)
  })

  it('rejects unknown commands, flags and inspect-only misuse', () => {
    expect(() => parseArgs(['frobnicate'])).toThrowError(/unknown command/)
    expect(() => parseArgs(['inspect', '--revision', '2'])).toThrowError(
      /does not accept apply-only options/,
    )
    expect(() => parseArgs(['apply', '--revision', '2', '--wat'])).toThrowError(
      /unknown argument/,
    )
  })

  it('rejects non-loopback or non-CLI bridge URLs', () => {
    expect(normalizeCliEndpoint(DEFAULT_CLI_URL)).toContain('/cli')
    expect(normalizeCliEndpoint('ws://evil.example:8787/cli')).toBeNull()
    expect(normalizeCliEndpoint('ws://127.0.0.1:8787/browser')).toBeNull()
    expect(normalizeCliEndpoint('http://127.0.0.1:8787/cli')).toBeNull()
  })
})

describe('CLI batch shaping', () => {
  it('accepts a command array and injects the exact versioned envelope', () => {
    const commands = [
      { type: 'resize-part', partId: 'part-a', axis: 'y', factor: 2 },
    ]
    expect(buildBatch(commands, 7)).toEqual({
      dslVersion: 1,
      baseRevision: 7,
      commands,
    })
  })

  it('forwards add-part and transform-part commands unchanged', () => {
    const commands = [
      {
        type: 'add-part',
        primitive: 'box',
        position: { x: 0, y: 0.5, z: 0 },
      },
      {
        type: 'transform-part',
        partId: 'part-box-r0-0',
        scale: { x: 2, y: 1, z: 1 },
      },
    ]
    expect(buildBatch(commands, 0)).toEqual({
      dslVersion: 1,
      baseRevision: 0,
      commands,
    })
  })

  it('carries an input label and allows a flag override', () => {
    const input = {
      label: 'from file',
      commands: [
        { type: 'resize-part', partId: 'part-a', axis: 'x', factor: 3 },
      ],
    }
    expect(buildBatch(input, 2).label).toBe('from file')
    expect(buildBatch(input, 2, 'from flag').label).toBe('from flag')
  })

  it('rejects conflicting revisions, versions and unknown fields', () => {
    const commands = []
    expect(() =>
      buildBatch({ baseRevision: 3, commands }, 4),
    ).toThrowError(/conflicts with --revision/)
    expect(() =>
      buildBatch({ dslVersion: 2, commands }, 4),
    ).toThrowError(/dslVersion must be 1/)
    expect(() =>
      buildBatch({ extra: true, commands }, 4),
    ).toThrowError(/unknown field "extra"/)
    expect(() => buildBatch({}, 4)).toThrowError(/requires a "commands" array/)
  })
})

describe('CLI against the real bridge protocol', () => {
  it('inspects and prints revision plus selected ids as JSON', async () => {
    const browser = await connectBrowser()
    const pending = runCli(
      ['inspect', '--url', `${base}/cli`, '--pretty'],
      { env: { LOWPOLY_BRIDGE_PAIRING_CODE: browser.code } },
    )

    await expect(browser.socket.next()).resolves.toMatchObject({
      type: 'client-paired',
    })
    const request = await browser.socket.next()
    expect(request).toMatchObject({ type: 'request', action: 'inspect' })
    browser.socket.send({
      type: 'inspect-result',
      requestId: request.requestId,
      inspection: INSPECTION,
    })

    const result = await pending
    expect(result.code).toBe(EXIT_OK)
    expect(parseStdout(result)).toEqual(INSPECTION)
    expect(result.stdout.startsWith('{\n  "revision": 4')).toBe(true)
    expect(result.stderr).toBe('')
  })

  it('applies the exact versioned batch with the explicit revision', async () => {
    const browser = await connectBrowser()
    const pending = runCli(
      [
        'apply',
        '--revision',
        '4',
        '--file',
        fixture('batch-resize.json'),
        '--url',
        `${base}/cli`,
      ],
      { env: { LOWPOLY_BRIDGE_PAIRING_CODE: browser.code } },
    )

    await browser.socket.next() // client-paired
    const request = await browser.socket.next()
    expect(request).toMatchObject({ type: 'request', action: 'execute' })
    expect(request.batch).toEqual({
      dslVersion: 1,
      baseRevision: 4,
      label: 'CLI resize',
      commands: [
        { type: 'resize-part', partId: 'part-a', axis: 'y', factor: 2 },
      ],
    })

    const applied = {
      ok: true,
      revision: 5,
      affected: { partIds: ['part-a'], faceIds: [] },
      label: 'CLI resize',
    }
    browser.socket.send({
      type: 'apply-result',
      requestId: request.requestId,
      result: applied,
    })

    const result = await pending
    expect(result.code).toBe(EXIT_OK)
    expect(parseStdout(result)).toEqual(applied)
  })

  it('accepts a batch piped on stdin', async () => {
    const browser = await connectBrowser()
    const pending = runCli(
      ['apply', '--revision', '4', '--stdin', '--url', `${base}/cli`],
      {
        env: { LOWPOLY_BRIDGE_PAIRING_CODE: browser.code },
        input: JSON.stringify([
          { type: 'resize-part', partId: 'part-a', axis: 'z', factor: 1.5 },
        ]),
      },
    )

    await browser.socket.next() // client-paired
    const request = await browser.socket.next()
    expect(request.batch).toEqual({
      dslVersion: 1,
      baseRevision: 4,
      commands: [
        { type: 'resize-part', partId: 'part-a', axis: 'z', factor: 1.5 },
      ],
    })
    browser.socket.send({
      type: 'apply-result',
      requestId: request.requestId,
      result: {
        ok: true,
        revision: 5,
        affected: { partIds: ['part-a'], faceIds: [] },
        label: null,
      },
    })

    const result = await pending
    expect(result.code).toBe(EXIT_OK)
    expect(parseStdout(result).ok).toBe(true)
  })

  it('maps a stale revision to exit 3 without dropping the result', async () => {
    const browser = await connectBrowser()
    const pending = runCli(
      [
        'apply',
        '--revision',
        '2',
        '--file',
        fixture('batch-resize.json'),
        '--url',
        `${base}/cli`,
      ],
      { env: { LOWPOLY_BRIDGE_PAIRING_CODE: browser.code } },
    )

    await browser.socket.next() // client-paired
    const request = await browser.socket.next()
    const stale = {
      ok: false,
      code: 'stale-revision',
      revision: 4,
      issues: [],
    }
    browser.socket.send({
      type: 'apply-result',
      requestId: request.requestId,
      result: stale,
    })

    const result = await pending
    expect(result.code).toBe(EXIT_STALE)
    expect(parseStdout(result)).toEqual(stale)
    expect(result.stderr).toContain('stale revision')
  })

  it('reports malformed JSON from a file before touching the bridge', async () => {
    const result = await runCli([
      'apply',
      '--revision',
      '4',
      '--file',
      fixture('batch-malformed.json'),
      '--url',
      `${base}/cli`,
    ])
    expect(result.code).toBe(EXIT_USAGE)
    expect(parseStdout(result)).toMatchObject({
      ok: false,
      error: { code: 'invalid-json' },
    })
    expect(result.stderr).toContain('not valid JSON')
  })

  it('reports malformed JSON from stdin', async () => {
    const result = await runCli(
      ['apply', '--revision', '4', '--stdin', '--url', `${base}/cli`],
      { input: 'not json' },
    )
    expect(result.code).toBe(EXIT_USAGE)
    expect(parseStdout(result).error.code).toBe('invalid-json')
  })

  it('rejects a batch revision that conflicts with --revision', async () => {
    const result = await runCli([
      'apply',
      '--revision',
      '4',
      '--file',
      fixture('batch-conflicting-revision.json'),
      '--url',
      `${base}/cli`,
    ])
    expect(result.code).toBe(EXIT_USAGE)
    expect(parseStdout(result).error.code).toBe('usage')
    expect(result.stderr).toContain('conflicts with --revision')
  })

  it('exits 2 when the browser tab disconnects', async () => {
    const browser = await connectBrowser()
    const pending = runCli(['inspect', '--url', `${base}/cli`], {
      env: { LOWPOLY_BRIDGE_PAIRING_CODE: browser.code },
    })

    await browser.socket.next() // client-paired
    browser.socket.close()

    const result = await pending
    expect(result.code).toBe(EXIT_BRIDGE)
    expect(parseStdout(result).error.code).toBeTruthy()
    expect(result.stderr).not.toContain(browser.code)
  })

  it('times out when the editor never answers', async () => {
    const browser = await connectBrowser()
    const pending = runCli(
      ['inspect', '--url', `${base}/cli`, '--timeout-ms', '250'],
      { env: { LOWPOLY_BRIDGE_PAIRING_CODE: browser.code } },
    )

    await browser.socket.next() // client-paired
    await browser.socket.next() // request, intentionally unanswered

    const result = await pending
    expect(result.code).toBe(EXIT_BRIDGE)
    expect(parseStdout(result).error.code).toBe('timeout')
    expect(result.stderr).toContain('timed out')
  })

  it('never echoes a rejected pairing code', async () => {
    await connectBrowser()
    const secret = 'distinctive-secret-pairing-code'
    const result = await runCli(['inspect', '--url', `${base}/cli`], {
      env: { LOWPOLY_BRIDGE_PAIRING_CODE: secret },
    })
    expect(result.code).toBe(EXIT_BRIDGE)
    expect(parseStdout(result).error.code).toBe('pairing-invalid')
    expect(result.stdout).not.toContain(secret)
    expect(result.stderr).not.toContain(secret)
  })

  it('prints help as human text', async () => {
    const result = await runCli(['help'])
    expect(result.code).toBe(EXIT_OK)
    expect(result.stdout).toContain('Usage:')
    expect(result.stdout).toContain('--revision')
  })
})
