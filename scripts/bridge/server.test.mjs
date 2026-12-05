import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createBridgeServer } from './server.mjs'
import { openWebSocket } from './testWebSocket.mjs'

const ORIGIN = 'http://localhost:5173'
const INSPECTION = {
  revision: 4,
  selection: { partIds: ['part-a'], groupIds: [], faceIds: [] },
  groups: [],
  parts: [],
  faces: [],
}

let server
let base
let sockets

function track(socket) {
  sockets.push(socket)
  return socket
}

async function connectBrowser(origin = ORIGIN) {
  const socket = track(await openWebSocket(`${base}/browser`, { origin }))
  const welcome = await socket.next()
  expect(welcome.type).toBe('welcome')
  expect(welcome.protocolVersion).toBe(1)
  expect(typeof welcome.tabId).toBe('string')
  const code = await socket.next()
  expect(code.type).toBe('pairing-code')
  expect(typeof code.code).toBe('string')
  return { socket, tabId: welcome.tabId, code: code.code }
}

async function connectCli() {
  return track(await openWebSocket(`${base}/cli`))
}

async function pair(cli, code, name = 'test-cli') {
  cli.send({ type: 'pair', code, clientName: name })
  const paired = await cli.next()
  expect(paired.type).toBe('paired')
  return paired
}

async function expectNoRequest(socket, timeoutMs = 150) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const message = await socket.next(deadline - Date.now())
      if (message.type === 'request') {
        throw new Error(`unexpected request: ${JSON.stringify(message)}`)
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.startsWith('timed out') ||
          error.message.startsWith('socket closed'))
      ) {
        return
      }
      throw error
    }
  }
}

beforeEach(async () => {
  process.env.LOWPOLY_BRIDGE_QUIET = '1'
  sockets = []
  server = createBridgeServer({
    port: 0,
    allowedOrigins: [ORIGIN],
    pairingCodeTtlMs: 300,
    requestTimeoutMs: 250,
    authTimeoutMs: 1000,
    maxMessageBytes: 2048,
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

describe('bridge upgrade authentication', () => {
  it('rejects non-allowlisted, missing and cross-site origins', async () => {
    await expect(
      openWebSocket(`${base}/browser`, { origin: 'http://evil.example:5173' }),
    ).rejects.toMatchObject({ statusCode: 403 })
    await expect(openWebSocket(`${base}/browser`)).rejects.toMatchObject({
      statusCode: 403,
    })
    await expect(
      openWebSocket(`${base}/cli`, { origin: ORIGIN }),
    ).rejects.toMatchObject({ statusCode: 403 })

    const browser = await connectBrowser()
    expect(browser.tabId.length).toBeGreaterThan(0)
  })

  it('rejects unknown paths and non-loopback Host headers', async () => {
    await expect(
      openWebSocket(`${base}/other`, { origin: ORIGIN }),
    ).rejects.toMatchObject({ statusCode: 404 })
    await expect(
      openWebSocket(`${base}/browser`, {
        origin: ORIGIN,
        headers: { Host: 'evil.example' },
      }),
    ).rejects.toMatchObject({ statusCode: 403 })
  })
})

describe('pairing and tab isolation', () => {
  it('routes inspect results to the paired tab only', async () => {
    const first = await connectBrowser()
    const second = await connectBrowser()
    const cli = await connectCli()

    const paired = await pair(cli, first.code)
    expect(paired.tabId).toBe(first.tabId)
    expect(paired.sessionToken.length).toBeGreaterThan(20)
    await expect(first.socket.next()).resolves.toMatchObject({
      type: 'client-paired',
      client: { name: 'test-cli' },
    })
    await expectNoRequest(second.socket)

    cli.send({
      type: 'inspect',
      token: paired.sessionToken,
      clientRequestId: 'call-1',
    })

    const request = await first.socket.next()
    expect(request).toMatchObject({ type: 'request', action: 'inspect' })
    await expectNoRequest(second.socket)

    first.socket.send({
      type: 'inspect-result',
      requestId: request.requestId,
      inspection: INSPECTION,
    })

    const result = await cli.next()
    expect(result).toMatchObject({
      type: 'inspect-result',
      requestId: request.requestId,
      clientRequestId: 'call-1',
      inspection: INSPECTION,
    })
    await expectNoRequest(second.socket)
  })

  it('forwards one unchanged DSL batch and its result', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()
    const paired = await pair(cli, browser.code)
    await browser.socket.next() // client-paired

    const batch = {
      dslVersion: 1,
      baseRevision: 4,
      label: 'resize',
      commands: [
        { type: 'resize-part', partId: 'part-a', axis: 'y', factor: 2 },
      ],
    }
    cli.send({ type: 'apply', token: paired.sessionToken, batch })

    const request = await browser.socket.next()
    expect(request).toMatchObject({
      type: 'request',
      action: 'execute',
      batch,
    })
    expect(request.batch).toEqual(batch)

    const editResult = {
      ok: true,
      revision: 5,
      affected: { partIds: ['part-a'], faceIds: [] },
      label: 'resize',
    }
    browser.socket.send({
      type: 'apply-result',
      requestId: request.requestId,
      result: editResult,
    })

    await expect(cli.next()).resolves.toMatchObject({
      type: 'apply-result',
      requestId: request.requestId,
      result: editResult,
    })
  })

  it('reports invalid, used and expired pairing codes', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()

    cli.send({ type: 'pair', code: 'not-a-real-code' })
    await expect(cli.next()).resolves.toMatchObject({
      type: 'error',
      code: 'pairing-invalid',
    })

    const paired = await pair(cli, browser.code)
    expect(paired.type).toBe('paired')
    await browser.socket.next() // client-paired

    const replay = await connectCli()
    replay.send({ type: 'pair', code: browser.code })
    await expect(replay.next()).resolves.toMatchObject({
      type: 'error',
      code: 'pairing-used',
    })

    const expiryBrowser = await connectBrowser()
    expiryBrowser.socket.send({ type: 'new-pairing-code' })
    const newCodeMessage = await expiryBrowser.socket.next()
    expect(newCodeMessage.type).toBe('pairing-code')
    await new Promise((resolve) => setTimeout(resolve, 360))
    const expired = await connectCli()
    expired.send({ type: 'pair', code: newCodeMessage.code })
    await expect(expired.next()).resolves.toMatchObject({
      type: 'error',
      code: 'pairing-expired',
    })
  })

  it('invalidates the previous code when a new one is requested', async () => {
    const browser = await connectBrowser()
    const oldCode = browser.code
    browser.socket.send({ type: 'new-pairing-code' })
    const nextCode = await browser.socket.next()
    expect(nextCode.type).toBe('pairing-code')
    expect(nextCode.code).not.toBe(oldCode)

    const cli = await connectCli()
    cli.send({ type: 'pair', code: oldCode })
    await expect(cli.next()).resolves.toMatchObject({
      type: 'error',
      code: 'pairing-invalid',
    })
    const paired = await pair(cli, nextCode.code)
    expect(paired.type).toBe('paired')
  })

  it('rejects a wrong token without forwarding a request', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()
    const paired = await pair(cli, browser.code)
    await browser.socket.next() // client-paired

    cli.send({ type: 'inspect', token: 'wrong-token' })
    await expect(cli.next()).resolves.toMatchObject({
      type: 'error',
      code: 'unauthorized',
    })
    await expectNoRequest(browser.socket)

    cli.send({ type: 'inspect', token: paired.sessionToken })
    await expect(browser.socket.next()).resolves.toMatchObject({
      type: 'request',
      action: 'inspect',
    })
  })
})

describe('malformed, oversized and disconnected requests', () => {
  it('returns structured errors for malformed JSON and bad envelopes', async () => {
    const browser = await connectBrowser()
    browser.socket.sendText('{')
    await expect(browser.socket.next()).resolves.toMatchObject({
      type: 'bridge-error',
      code: 'malformed',
    })

    const cli = await connectCli()
    cli.sendText('{')
    await expect(cli.next()).resolves.toMatchObject({
      type: 'error',
      code: 'malformed',
    })
  })

  it('closes browser and CLI connections that exceed the message limit', async () => {
    const browser = await connectBrowser()
    browser.socket.sendText('x'.repeat(4096))
    await expect(browser.socket.waitForClose()).resolves.toMatchObject({
      code: 1009,
    })

    const cli = await connectCli()
    cli.sendText('x'.repeat(4096))
    await expect(cli.waitForClose()).resolves.toMatchObject({ code: 1009 })
  })

  it('times out an unanswered request', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()
    const paired = await pair(cli, browser.code)
    await browser.socket.next() // client-paired

    cli.send({ type: 'inspect', token: paired.sessionToken })
    await expect(browser.socket.next()).resolves.toMatchObject({
      type: 'request',
    })
    await expect(cli.next(1500)).resolves.toMatchObject({
      type: 'error',
      code: 'request-timeout',
    })
    expect(server.stats().pendingRequests).toBe(0)
  })

  it('fails outstanding and future requests when the tab disconnects', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()
    const paired = await pair(cli, browser.code)
    await browser.socket.next() // client-paired

    browser.socket.close()
    await expect(cli.next()).resolves.toMatchObject({
      type: 'error',
      code: 'tab-disconnected',
    })
    await expect(cli.waitForClose()).resolves.toMatchObject({ code: 4001 })
    expect(server.stats()).toMatchObject({ tabs: 0, clients: 0 })
  })

  it('revokes the paired client from the editor UI', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()
    const paired = await pair(cli, browser.code)
    const notice = await browser.socket.next()
    expect(notice).toMatchObject({
      type: 'client-paired',
      client: { id: paired.clientId },
    })

    browser.socket.send({
      type: 'revoke-client',
      clientId: paired.clientId,
    })
    await expect(browser.socket.next()).resolves.toMatchObject({
      type: 'client-disconnected',
      clientId: paired.clientId,
    })
    await expect(cli.next()).resolves.toMatchObject({
      type: 'error',
      code: 'revoked',
    })
    await expect(cli.waitForClose()).resolves.toMatchObject({ code: 4002 })
    expect(server.stats()).toMatchObject({ tabs: 1, clients: 0 })
  })

  it('cleans up pairing state and clients when their sockets close', async () => {
    const browser = await connectBrowser()
    const cli = await connectCli()
    await pair(cli, browser.code)
    await browser.socket.next() // client-paired

    cli.close()
    await browser.socket.next() // client-disconnected
    expect(server.stats()).toMatchObject({ tabs: 1, clients: 0 })

    browser.socket.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(server.stats()).toMatchObject({
      tabs: 0,
      clients: 0,
      pendingRequests: 0,
    })
  })
})
