#!/usr/bin/env node
/**
 * Independent reference client for the Lowpoly external-texture protocol v1.
 *
 * Publishes the minimum a plugin author needs: parse an `LPM1:` connection
 * code, say hello, receive the seeded texture, say ready, push one edited
 * full frame, wait for the final acknowledgment, and disconnect. It has no
 * dependency on the Aseprite extension or on Modler internals — only a
 * WebSocket client (Node >= 22 global `WebSocket`, or any injectable
 * implementation with the same surface).
 *
 * Usage:
 *   node integrations/reference-client/reference-client.mjs 'LPM1:<port>:<token>'
 *
 * The connection code comes from a Modler window in Paint mode
 * (Edit in External App). The script prints one JSON line describing the
 * pairing, the seed hash, the frame it sent and the host's acknowledgment.
 */

export const REFERENCE_CLIENT_INFO = {
  id: 'reference-client',
  name: 'Reference Client',
  version: '1.0.0',
}

export function parseConnectionCode(code) {
  if (typeof code !== 'string') {
    throw new Error('connection code must be a string')
  }
  const trimmed = code.trim()
  const match = /^LPM1:(\d+):([0-9a-fA-F]+)$/i.exec(trimmed)
  if (match === null) {
    throw new Error('connection code must look like LPM1:<port>:<token>')
  }
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('connection code port must be between 1 and 65535')
  }
  return {
    port,
    token: match[2],
    url: `ws://127.0.0.1:${port}/lowpoly-texture/v1`,
  }
}

/**
 * The example unsaved edit used by the conformance fixtures: paints the
 * top-left pixel magenta and the bottom-right pixel half-transparent cyan.
 * Real plugins composite their own document here instead.
 */
export function referenceEdit(seed, width, height) {
  const edited = Uint8Array.from(seed)
  const setPixel = (x, y, pixel) => {
    const index = (y * width + x) * 4
    edited[index] = pixel[0]
    edited[index + 1] = pixel[1]
    edited[index + 2] = pixel[2]
    edited[index + 3] = pixel[3]
  }
  setPixel(0, 0, [255, 0, 255, 255])
  setPixel(width - 1, height - 1, [0, 255, 255, 128])
  return edited
}

async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Run one full reference pairing against a Modler window.
 *
 * Options:
 * - code: the `LPM1:` copy code shown in Paint.
 * - WebSocketImpl: constructor compatible with the global WebSocket
 *   (defaults to `globalThis.WebSocket`).
 * - mutate(seed, width, height): build the edited frame bytes.
 * - timeoutMs: bound for each host reply (welcome, seed, frame-ack).
 */
export async function runReferenceClient({
  code,
  WebSocketImpl = globalThis.WebSocket,
  mutate = referenceEdit,
  clientInfo = REFERENCE_CLIENT_INFO,
  timeoutMs = 20_000,
} = {}) {
  const { url, token } = parseConnectionCode(code)
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('no WebSocket implementation available; pass WebSocketImpl')
  }
  const socket = new WebSocketImpl(url)
  socket.binaryType = 'arraybuffer'
  const debug = (...args) => {
    if (typeof process !== 'undefined' && process.env?.LOWPOLY_REFERENCE_DEBUG === '1') {
      console.error('[reference-client]', ...args)
    }
  }

  const pendingBinary = []
  let settleNextBinary = null
  const nextBinary = () => {
    if (pendingBinary.length > 0) {
      return Promise.resolve(pendingBinary.shift())
    }
    return new Promise((resolve) => {
      settleNextBinary = resolve
    })
  }
  let settleWelcome
  let settleAck
  let rejectPending
  const failure = new Promise((_, reject) => {
    rejectPending = reject
  })
  const welcomePromise = new Promise((resolve) => {
    settleWelcome = resolve
  })
  const ackPromise = new Promise((resolve) => {
    settleAck = resolve
  })
  let opened = false
  let finished = false

  const fail = (error) => {
    if (!finished) {
      rejectPending(error)
    }
  }

  let messageChain = Promise.resolve()
  socket.onmessage = (event) => {
    messageChain = messageChain.then(async () => {
      try {
        const data = typeof event.data === 'string'
          ? event.data
          : event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : event.data instanceof Uint8Array
              ? event.data
              : new Uint8Array(await event.data.arrayBuffer())
        debug('message', typeof data === 'string' ? data.slice(0, 120) : `binary ${data.length}`)
        if (typeof data === 'string') {
          const message = JSON.parse(data)
          if (message.type === 'welcome') {
            settleWelcome(message)
          } else if (message.type === 'frame-ack') {
            settleAck(message)
          } else if (message.type === 'error') {
            fail(new Error(`host error: ${message.code ?? 'unknown'}`))
          } else if (message.type === 'status') {
            fail(new Error(`host status ${message.state}: ${message.reason ?? ''}`))
          }
        } else {
          const bytes = Uint8Array.from(data)
          if (settleNextBinary !== null) {
            const settle = settleNextBinary
            settleNextBinary = null
            settle(bytes)
          } else {
            pendingBinary.push(bytes)
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
  socket.onerror = () => fail(new Error('websocket transport error'))
  socket.onclose = () => {
    if (!finished) {
      fail(new Error('websocket closed before the exchange completed'))
    }
  }

  const withDeadline = (promise, label) => {
    let timer
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), timeoutMs)
    })
    return Promise.race([promise, failure, deadline]).finally(() => clearTimeout(timer))
  }

  try {
    await new Promise((resolve, reject) => {
      const previousOnOpen = socket.onopen
      socket.onopen = (event) => {
        if (typeof previousOnOpen === 'function') previousOnOpen(event)
        opened = true
        resolve()
      }
      socket.onerror = (event) => {
        fail(new Error('websocket transport error'))
        reject(new Error('websocket transport error'))
      }
    })
    void opened

    socket.send(JSON.stringify({
      type: 'hello',
      token,
      versions: [1],
      client: clientInfo,
    }))

    const welcome = await withDeadline(welcomePromise, 'welcome')
    debug('welcome received')
    const { sessionId, texture, limits } = welcome
    if (texture.format !== 'rgba8-srgb-straight') {
      throw new Error(`unsupported pixel format ${texture.format}`)
    }
    if (texture.byteLength !== texture.width * texture.height * 4) {
      throw new Error('welcome byteLength does not match its dimensions')
    }

    // Exactly one binary message follows welcome: the seed. Awaiting a
    // waiter promise (not polling) keeps the event loop free to deliver it.
    debug('waiting for seed bytes')
    const seed = await withDeadline(nextBinary(), 'seed bytes')
    if (seed.length !== texture.byteLength) {
      throw new Error(`seed has ${seed.length} bytes, expected ${texture.byteLength}`)
    }

    socket.send(JSON.stringify({ type: 'ready', sessionId }))

    const edited = mutate(seed, texture.width, texture.height)
    if (edited.length !== texture.byteLength) {
      throw new Error('edited frame does not match the seeded dimensions')
    }
    const seq = 1
    socket.send(JSON.stringify({
      type: 'frame',
      sessionId,
      seq,
      width: texture.width,
      height: texture.height,
      byteLength: edited.length,
    }))
    socket.send(edited)

    const ack = await withDeadline(ackPromise, 'frame-ack')
    if (ack.sessionId !== sessionId || ack.seq !== seq) {
      throw new Error('frame-ack does not match the outstanding frame')
    }

    socket.send(JSON.stringify({ type: 'disconnect', sessionId }))
    finished = true
    socket.close()

    return {
      ok: true,
      sessionId,
      texture,
      limits,
      seedSha256: await sha256Hex(seed),
      sentFrame: {
        seq,
        byteLength: edited.length,
        sha256: await sha256Hex(edited),
      },
      ack,
    }
  } catch (error) {
    finished = true
    try {
      socket.close()
    } catch {
      // The socket is already gone; the original error is the useful one.
    }
    throw error
  }
}

const isMain = typeof process !== 'undefined'
  && Array.isArray(process.argv)
  && import.meta.url === new URL(`file://${process.argv[1]}`).href

if (isMain) {
  const code = process.argv[2] ?? process.env.LOWPOLY_TEXTURE_CODE
  if (code === undefined) {
    console.error(JSON.stringify({ ok: false, error: 'usage: reference-client.mjs <LPM1 code>' }))
    process.exit(1)
  }
  runReferenceClient({ code })
    .then((result) => {
      console.log(JSON.stringify(result))
    })
    .catch((error) => {
      console.error(JSON.stringify({ ok: false, error: error.message }))
      process.exit(1)
    })
}
