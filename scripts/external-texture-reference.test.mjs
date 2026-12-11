/**
 * Conformance check for the published protocol v1 reference client.
 *
 * The host below is an independent, minimal implementation of the wire
 * contract in docs/external-texture-protocol.md (built on the standalone
 * `ws` server, which shares no code with the Modler host). Running the
 * reference client from integrations/ against it proves a plugin author can
 * pair, receive the asymmetric fixture seed, push an unsaved edit and
 * disconnect using only the published messages.
 */
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  parseConnectionCode,
  runReferenceClient,
} from '../integrations/reference-client/reference-client.mjs'

const fixture = JSON.parse(
  await readFile(
    new URL('../integrations/reference-client/fixtures/asymmetric-8x4.json', import.meta.url),
    'utf8',
  ),
)
const seedBytes = Buffer.from(fixture.seedHex, 'hex')
const editBytes = Buffer.from(fixture.editHex, 'hex')
const TOKEN = '00112233445566778899aabbccddeeff'

function startHost({ rejectHelloWith = null } = {}) {
  const seen = { order: [], hello: null, ready: null, frameMeta: null, frameBytes: null, disconnect: null }
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', (socket) => {
    let pendingMeta = null
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        seen.order.push('binary')
        seen.frameBytes = Buffer.from(data)
        if (pendingMeta !== null) {
          socket.send(JSON.stringify({
            type: 'frame-ack',
            sessionId: pendingMeta.sessionId,
            seq: pendingMeta.seq,
            outcome: 'applied',
          }))
        }
        return
      }
      const message = JSON.parse(data.toString('utf8'))
      seen.order.push(message.type)
      if (message.type === 'hello') {
        seen.hello = message
        if (rejectHelloWith !== null) {
          socket.send(JSON.stringify({ type: 'error', code: rejectHelloWith }))
          socket.close()
          return
        }
        socket.send(JSON.stringify({
          type: 'welcome',
          version: 1,
          sessionId: 'test-session',
          texture: {
            name: 'Texture page',
            width: fixture.width,
            height: fixture.height,
            byteLength: fixture.byteLength,
            format: fixture.format,
            shared: false,
          },
          limits: { maxPixelBytes: 4_194_304, minFrameIntervalMs: 100, applyTimeoutMs: 15_000 },
        }))
        socket.send(seedBytes)
      } else if (message.type === 'ready') {
        seen.ready = message
      } else if (message.type === 'frame') {
        seen.frameMeta = message
        pendingMeta = message
      } else if (message.type === 'disconnect') {
        seen.disconnect = message
      }
    })
  })
  return { server, seen }
}

async function listen(server) {
  await new Promise((resolve) => server.on('listening', resolve))
  return server.address().port
}

async function stopHost(server) {
  for (const client of server.clients) {
    client.terminate()
  }
  await new Promise((resolve) => server.close(resolve))
}

describe('external texture reference client', () => {
  it('parses LPM1 codes with surrounding whitespace and rejects bad ports', () => {
    const parsed = parseConnectionCode(`  LPM1:51234:${TOKEN}\n`)
    expect(parsed.url).toBe('ws://127.0.0.1:51234/lowpoly-texture/v1')
    expect(parsed.token).toBe(TOKEN)
    expect(() => parseConnectionCode('LPM1:0:abc')).toThrow(/port/)
    expect(() => parseConnectionCode('ws://127.0.0.1:51234/lowpoly-texture/v1')).toThrow(/LPM1/)
  })

  it('pairs, receives the asymmetric seed, pushes an edit and disconnects', async () => {
    const { server, seen } = startHost()
    const port = await listen(server)
    try {
      const result = await runReferenceClient({ code: `LPM1:${port}:${TOKEN}` })
      expect(result.ok).toBe(true)
      expect(result.sessionId).toBe('test-session')
      expect(result.seedSha256).toBe(fixture.seedSha256)
      expect(result.sentFrame.sha256).toBe(fixture.editSha256)
      expect(result.ack).toMatchObject({ type: 'frame-ack', seq: 1, outcome: 'applied' })

      expect(seen.hello.token).toBe(TOKEN)
      expect(seen.hello.versions).toEqual([1])
      expect(seen.hello.client.name).toBe('Reference Client')
      expect(seen.ready).toEqual({ type: 'ready', sessionId: 'test-session' })
      expect(seen.frameMeta).toMatchObject({
        sessionId: 'test-session',
        seq: 1,
        width: fixture.width,
        height: fixture.height,
        byteLength: fixture.byteLength,
      })
      expect(seen.frameBytes.equals(editBytes)).toBe(true)
      expect(seen.disconnect).toEqual({ type: 'disconnect', sessionId: 'test-session' })
      expect(seen.order).toEqual(['hello', 'ready', 'frame', 'binary', 'disconnect'])
    } finally {
      await stopHost(server)
    }
  })

  it('surfaces a host protocol rejection instead of hanging', async () => {
    const { server } = startHost({ rejectHelloWith: 'unsupported-version' })
    const port = await listen(server)
    try {
      await expect(
        runReferenceClient({ code: `LPM1:${port}:${TOKEN}`, timeoutMs: 5_000 }),
      ).rejects.toThrow(/unsupported-version/)
    } finally {
      await stopHost(server)
    }
  })
})
