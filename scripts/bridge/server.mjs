#!/usr/bin/env node
/**
 * Loopback-only companion bridge for the live editor API.
 *
 * Run: node scripts/bridge/server.mjs [--port 8787] [--origin URL]...
 *
 * The browser opens an outbound WebSocket to `/browser`. A CLI opens `/cli`,
 * pairs with the one-time code shown in the browser, then sends inspect/apply
 * requests. Only the paired tab receives a request; the bridge never
 * broadcasts. See docs/local-bridge.md for the transport decision.
 */

import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

import {
  BRIDGE_AUTH_TIMEOUT_MS,
  BRIDGE_BROWSER_PATH,
  BRIDGE_CLI_PATH,
  BRIDGE_HEARTBEAT_INTERVAL_MS,
  BRIDGE_HEARTBEAT_TIMEOUT_MS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_REQUEST_TIMEOUT_MS,
  DEFAULT_BRIDGE_PORT,
  MAX_BRIDGE_MESSAGE_BYTES,
  MAX_PAIR_ATTEMPTS,
  MAX_PENDING_REQUESTS_PER_TAB,
  PAIRING_CODE_TTL_MS,
  isLoopbackHostname,
} from '../../src/scripting/bridgeProtocol.ts'

const MAX_REASON_BYTES = 120
const DEFAULT_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
]

export const DEFAULT_ALLOWED_ORIGINS = Object.freeze([...DEFAULT_ORIGINS])

const textDecoder = new TextDecoder('utf-8', { fatal: true })

function log(...parts) {
  if (process.env.LOWPOLY_BRIDGE_QUIET !== '1') {
    console.error('[lowpoly-bridge]', ...parts)
  }
}

function createId(prefix) {
  return `${prefix}-${randomBytes(9).toString('base64url')}`
}

function hashPairingCode(code) {
  return createHash('sha256').update(code).digest('base64url')
}

function normalizeOrigin(value) {
  try {
    return new URL(value).origin
  } catch {
    return null
  }
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') {
    return false
  }
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1'
  )
}

function hostnameFromHeader(value) {
  if (typeof value !== 'string') {
    return null
  }
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? null : value.slice(1, end).toLowerCase()
  }
  const colon = value.lastIndexOf(':')
  return (colon === -1 ? value : value.slice(0, colon)).toLowerCase()
}

function writeHttpError(socket, status, message) {
  if (socket.destroyed) {
    return
  }
  const body = `${message}\n`
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      '\r\n' +
      body,
  )
  socket.destroy()
}

function validWebSocketKey(value) {
  if (typeof value !== 'string') {
    return false
  }
  try {
    return Buffer.from(value, 'base64').length === 16
  } catch {
    return false
  }
}

function upgradeAccept(key) {
  return createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64')
}

function closeReason(reason) {
  const text = String(reason ?? '').slice(0, MAX_REASON_BYTES)
  return Buffer.from(text, 'utf8').subarray(0, MAX_REASON_BYTES)
}

/**
 * Minimal RFC 6455 server endpoint. It accepts only unfragmented text/control
 * frames, requires client masking, caps the accumulated frame size, and closes
 * on any unsupported extension or opcode.
 */
class WebSocketConnection {
  constructor(socket, initial, options) {
    this.socket = socket
    this.options = options
    this.buffer = initial.length > 0 ? Buffer.from(initial) : Buffer.alloc(0)
    this.closed = false
    this.handlers = options
    this.socket.setNoDelay(true)

    socket.on('data', (chunk) => this.onData(chunk))
    socket.on('error', () => this.finish(1006, 'socket error'))
    socket.on('close', () => this.finish(1006, 'socket closed'))
    this.drain()
  }

  get isOpen() {
    return !this.closed && !this.socket.destroyed
  }

  onData(chunk) {
    if (this.closed) {
      return
    }
    this.buffer = Buffer.concat([this.buffer, chunk])
    if (this.buffer.length > this.options.maxMessageBytes + 16 * 1024) {
      this.close(1009, 'message too large')
      return
    }
    this.drain()
  }

  finish(code, reason) {
    if (this.closed) {
      return
    }
    this.closed = true
    if (!this.socket.destroyed) {
      this.socket.end()
    }
    this.handlers.onClose?.({ code, reason })
  }

  sendFrame(opcode, payload) {
    if (!this.isOpen) {
      return false
    }
    const length = payload.length
    let header
    if (length < 126) {
      header = Buffer.alloc(2)
      header[1] = length
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4)
      header[1] = 126
      header.writeUInt16BE(length, 2)
    } else {
      header = Buffer.alloc(10)
      header[1] = 127
      header.writeBigUInt64BE(BigInt(length), 2)
    }
    header[0] = 0x80 | opcode
    this.socket.write(Buffer.concat([header, payload]))
    return true
  }

  sendText(text) {
    return this.sendFrame(0x1, Buffer.from(text, 'utf8'))
  }

  send(value) {
    try {
      return this.sendText(JSON.stringify(value))
    } catch {
      return false
    }
  }

  close(code = 1000, reason = '') {
    if (!this.isOpen) {
      this.finish(code, reason)
      return
    }
    const payload = Buffer.alloc(2 + Math.min(MAX_REASON_BYTES, Buffer.byteLength(reason)))
    payload.writeUInt16BE(code, 0)
    closeReason(reason).copy(payload, 2)
    this.sendFrame(0x8, payload)
    this.finish(code, reason)
  }

  drain() {
    while (!this.closed) {
      if (this.buffer.length < 2) {
        return
      }

      const first = this.buffer[0]
      const second = this.buffer[1]
      const fin = (first & 0x80) !== 0
      const rsv = first & 0x70
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2

      if (rsv !== 0) {
        this.close(1002, 'reserved bits set')
        return
      }
      if (!masked) {
        this.close(1002, 'client frames must be masked')
        return
      }
      if (!fin) {
        this.close(1003, 'fragmented messages are not supported')
        return
      }

      if (length === 126) {
        if (this.buffer.length < 4) {
          return
        }
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) {
          return
        }
        const high = this.buffer.readUInt32BE(2)
        if (high !== 0) {
          this.close(1009, 'message too large')
          return
        }
        length = this.buffer.readUInt32BE(6)
        offset = 10
      }

      if (opcode >= 0x8) {
        if (!fin || length > 125) {
          this.close(1002, 'invalid control frame')
          return
        }
      }
      if (length > this.options.maxMessageBytes) {
        this.close(1009, 'message too large')
        return
      }

      const frameLength = offset + 4 + length
      if (this.buffer.length < frameLength) {
        return
      }

      const mask = this.buffer.subarray(offset, offset + 4)
      const payload = Buffer.allocUnsafe(length)
      const data = this.buffer.subarray(offset + 4, frameLength)
      for (let index = 0; index < length; index += 1) {
        payload[index] = data[index] ^ mask[index % 4]
      }
      this.buffer = this.buffer.subarray(frameLength)

      if (opcode === 0x1) {
        let text
        try {
          text = textDecoder.decode(payload)
        } catch {
          this.close(1007, 'invalid utf-8')
          return
        }
        try {
          this.handlers.onMessage?.(text)
        } catch (error) {
          log('message handler failed', error)
          this.close(1011, 'internal error')
          return
        }
      } else if (opcode === 0x2) {
        this.close(1003, 'binary messages are not supported')
        return
      } else if (opcode === 0x8) {
        let code = 1000
        let reason = ''
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0)
          reason = payload.subarray(2).toString('utf8')
        }
        if (this.isOpen) {
          this.sendFrame(0x8, payload.subarray(0, 125))
        }
        this.finish(code, reason)
        return
      } else if (opcode === 0x9) {
        this.sendFrame(0xa, payload)
      } else if (opcode !== 0xa) {
        this.close(1003, 'unsupported opcode')
        return
      }
    }
  }
}

function parseMessage(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  if (typeof value.type !== 'string') {
    return null
  }
  return value
}

function sendError(connection, code, message, extra = {}) {
  connection.send({ type: 'error', code, message, ...extra })
}

/**
 * Create one bridge instance. Bind remains loopback-only; the port may be 0
 * for tests. `allowedOrigins` must contain exact browser origins.
 */
export function createBridgeServer(options = {}) {
  const port = options.port ?? DEFAULT_BRIDGE_PORT
  const allowedOrigins = new Set(
    (options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS)
      .map(normalizeOrigin)
      .filter((origin) => origin !== null),
  )
  const pairingCodeTtlMs = options.pairingCodeTtlMs ?? PAIRING_CODE_TTL_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? BRIDGE_REQUEST_TIMEOUT_MS
  const authTimeoutMs = options.authTimeoutMs ?? BRIDGE_AUTH_TIMEOUT_MS
  const maxMessageBytes = options.maxMessageBytes ?? MAX_BRIDGE_MESSAGE_BYTES
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? BRIDGE_HEARTBEAT_INTERVAL_MS
  const heartbeatTimeoutMs =
    options.heartbeatTimeoutMs ?? BRIDGE_HEARTBEAT_TIMEOUT_MS

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('bridge port must be an integer in 0..65535')
  }

  const tabs = new Map()
  const clients = new Map()
  const pairingCodes = new Map()
  let closed = false

  const httpServer = createServer((request, response) => {
    response.writeHead(404, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    response.end('Not found\n')
  })

  function sendToBrowser(tab, value) {
    if (tab?.connection?.isOpen) {
      tab.connection.send(value)
    }
  }

  function clearPairingCode(tab, notify = true) {
    if (tab.pairingHash === null) {
      return
    }
    const entry = pairingCodes.get(tab.pairingHash)
    if (entry !== undefined) {
      clearTimeout(entry.expiryTimer)
      clearTimeout(entry.cleanupTimer)
      if (!entry.used) {
        pairingCodes.delete(tab.pairingHash)
      }
    }
    tab.pairingHash = null
    if (notify) {
      sendToBrowser(tab, { type: 'pairing-code', code: null, expiresAt: null })
    }
  }

  function issuePairingCode(tab, notify = true) {
    clearPairingCode(tab, false)

    let code
    let hash
    do {
      code = randomBytes(9).toString('base64url')
      hash = hashPairingCode(code)
    } while (pairingCodes.has(hash))

    const expiresAt = Date.now() + pairingCodeTtlMs
    const entry = {
      tabId: tab.id,
      expiresAt,
      used: false,
      expiryTimer: null,
      cleanupTimer: null,
    }
    entry.expiryTimer = setTimeout(() => {
      if (pairingCodes.get(hash) !== entry || entry.used) {
        return
      }
      const current = tabs.get(entry.tabId)
      if (current !== undefined && current.pairingHash === hash) {
        current.pairingHash = null
        sendToBrowser(current, {
          type: 'pairing-code',
          code: null,
          expiresAt: null,
        })
      }
    }, pairingCodeTtlMs)
    entry.cleanupTimer = setTimeout(() => {
      if (pairingCodes.get(hash) === entry) {
        pairingCodes.delete(hash)
      }
    }, pairingCodeTtlMs * 2)

    entry.expiryTimer.unref?.()
    entry.cleanupTimer.unref?.()
    pairingCodes.set(hash, entry)
    tab.pairingHash = hash
    if (notify) {
      sendToBrowser(tab, {
        type: 'pairing-code',
        code,
        expiresAt,
      })
    }
    return { code, expiresAt }
  }

  function dropClient(client, code, message) {
    if (!clients.has(client.id)) {
      return
    }
    clients.delete(client.id)
    const tab = tabs.get(client.tabId)
    if (tab !== undefined) {
      for (const [requestId, pending] of tab.pending) {
        if (pending.client === client) {
          clearTimeout(pending.timer)
          tab.pending.delete(requestId)
        }
      }
    }
    if (tab !== undefined && tab.client === client) {
      tab.client = null
      sendToBrowser(tab, {
        type: 'client-disconnected',
        clientId: client.id,
      })
    }
    if (client.connection.isOpen) {
      if (code !== null) {
        sendError(client.connection, code, message)
      }
      client.connection.close(code === 'revoked' ? 4002 : 4001, message)
    }
  }

  function clearPending(tab) {
    for (const pending of tab.pending.values()) {
      clearTimeout(pending.timer)
    }
    tab.pending.clear()
  }

  function dropTab(tab, reason) {
    if (!tabs.has(tab.id)) {
      return
    }
    tabs.delete(tab.id)
    clearPending(tab)
    if (tab.pairingHash !== null) {
      const entry = pairingCodes.get(tab.pairingHash)
      if (entry !== undefined) {
        clearTimeout(entry.expiryTimer)
        clearTimeout(entry.cleanupTimer)
        pairingCodes.delete(tab.pairingHash)
      }
      tab.pairingHash = null
    }
    if (tab.client !== null) {
      const client = tab.client
      tab.client = null
      dropClient(
        client,
        'tab-disconnected',
        'the paired editor tab disconnected',
      )
    }
    if (tab.connection.isOpen) {
      tab.connection.close(4001, reason)
    }
  }

  function handleBrowserMessage(tab, text) {
    tab.lastSeen = Date.now()
    const message = parseMessage(text)
    if (message === null) {
      sendToBrowser(tab, {
        type: 'bridge-error',
        code: 'malformed',
        message: 'expected a JSON object with a string type',
      })
      return
    }

    switch (message.type) {
      case 'pong':
        return
      case 'new-pairing-code':
        if (tab.client !== null) {
          sendToBrowser(tab, {
            type: 'bridge-error',
            code: 'tab-busy',
            message: 'unpair the current client before creating a new code',
          })
          return
        }
        issuePairingCode(tab)
        return
      case 'revoke-client': {
        if (typeof message.clientId !== 'string') {
          sendToBrowser(tab, {
            type: 'bridge-error',
            code: 'bad-request',
            message: 'revoke-client requires clientId',
          })
          return
        }
        if (tab.client !== null && tab.client.id === message.clientId) {
          dropClient(tab.client, 'revoked', 'the editor revoked this client')
        }
        return
      }
      case 'inspect-result':
      case 'apply-result':
      case 'request-error': {
        if (typeof message.requestId !== 'string') {
          sendToBrowser(tab, {
            type: 'bridge-error',
            code: 'bad-request',
            message: 'result messages require requestId',
          })
          return
        }
        const pending = tab.pending.get(message.requestId)
        if (pending === undefined) {
          return
        }
        clearTimeout(pending.timer)
        tab.pending.delete(message.requestId)
        const client = pending.client
        if (!clients.has(client.id) || client.connection === null) {
          return
        }
        if (!client.connection.isOpen) {
          return
        }

        if (message.type === 'request-error') {
          if (typeof message.message !== 'string') {
            return
          }
          sendError(
            client.connection,
            typeof message.code === 'string' ? message.code : 'bridge-error',
            message.message,
            {
              requestId: message.requestId,
              clientRequestId: pending.clientRequestId,
            },
          )
          return
        }

        if (
          message.type === 'inspect-result' &&
          pending.action === 'inspect'
        ) {
          client.connection.send({
            type: 'inspect-result',
            requestId: message.requestId,
            ...(pending.clientRequestId === undefined
              ? {}
              : { clientRequestId: pending.clientRequestId }),
            inspection: message.inspection,
          })
          return
        }

        if (message.type === 'apply-result' && pending.action === 'execute') {
          client.connection.send({
            type: 'apply-result',
            requestId: message.requestId,
            ...(pending.clientRequestId === undefined
              ? {}
              : { clientRequestId: pending.clientRequestId }),
            result: message.result,
          })
          return
        }

        sendError(client.connection, 'bad-request', 'unexpected result type', {
          requestId: message.requestId,
          clientRequestId: pending.clientRequestId,
        })
        return
      }
      default:
        sendToBrowser(tab, {
          type: 'bridge-error',
          code: 'unknown-message',
          message: `unknown browser message "${message.type}"`,
        })
    }
  }

  function handleCliMessage(client, text) {
    client.lastSeen = Date.now()
    const message = parseMessage(text)
    if (message === null) {
      sendError(client.connection, 'malformed', 'expected a JSON object')
      return
    }

    if (client.connection === null) {
      return
    }

    if (!client.token) {
      if (message.type === 'ping') {
        client.connection.send({ type: 'pong' })
        return
      }
      if (message.type !== 'pair') {
        sendError(client.connection, 'unauthorized', 'pair before sending requests')
        return
      }
      if (typeof message.code !== 'string' || message.code.length > 128) {
        client.failedAttempts += 1
        sendError(client.connection, 'pairing-invalid', 'a pairing code is required')
        if (client.failedAttempts >= MAX_PAIR_ATTEMPTS) {
          client.connection.close(4003, 'too many pairing attempts')
        }
        return
      }

      const hash = hashPairingCode(message.code)
      const entry = pairingCodes.get(hash)
      let failure = null
      if (entry === undefined) {
        failure = ['pairing-invalid', 'unknown pairing code']
      } else if (entry.used) {
        failure = ['pairing-used', 'that pairing code was already used']
      } else if (entry.expiresAt <= Date.now()) {
        failure = ['pairing-expired', 'that pairing code expired']
      }

      const tab = entry === undefined ? undefined : tabs.get(entry.tabId)
      if (failure === null && tab === undefined) {
        failure = ['tab-disconnected', 'the editor tab is no longer connected']
      }
      if (failure === null && tab.client !== null) {
        failure = ['tab-busy', 'that editor tab already has a paired client']
      }

      if (failure !== null) {
        client.failedAttempts += 1
        sendError(client.connection, failure[0], failure[1])
        if (client.failedAttempts >= MAX_PAIR_ATTEMPTS) {
          client.connection.close(4003, 'too many pairing attempts')
        }
        return
      }

      entry.used = true
      clearTimeout(entry.expiryTimer)
      const current = tabs.get(entry.tabId)
      if (current === undefined) {
        sendError(client.connection, 'tab-disconnected', 'the editor tab disconnected')
        return
      }
      current.pairingHash = null
      current.pairingCode = null

      const name =
        typeof message.clientName === 'string' &&
        message.clientName.trim().length > 0
          ? message.clientName.trim().slice(0, 64)
          : 'CLI client'
      const token = randomBytes(32).toString('base64url')
      client.token = token
      client.tabId = tab.id
      client.name = name
      clients.set(client.id, client)
      tab.client = client
      tab.lastSeen = Date.now()

      client.connection.send({
        type: 'paired',
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        sessionToken: token,
        tabId: tab.id,
        clientId: client.id,
        clientName: name,
      })
      sendToBrowser(tab, {
        type: 'client-paired',
        client: { id: client.id, name },
      })
      return
    }

    if (message.type === 'ping') {
      client.connection.send({ type: 'pong' })
      return
    }
    if (message.type === 'revoke') {
      dropClient(client, 'revoked', 'the client revoked its own session')
      return
    }
    if (typeof message.token !== 'string' || message.token !== client.token) {
      sendError(client.connection, 'unauthorized', 'invalid session token')
      return
    }
    if (message.type !== 'inspect' && message.type !== 'apply') {
      sendError(
        client.connection,
        'unknown-message',
        `unknown or disallowed client message "${message.type}"`,
      )
      return
    }

    const tab = tabs.get(client.tabId)
    if (tab === undefined || tab.client !== client) {
      dropClient(client, 'tab-disconnected', 'the paired editor tab disconnected')
      return
    }
    if (tab.pending.size >= MAX_PENDING_REQUESTS_PER_TAB) {
      sendError(client.connection, 'bridge-busy', 'too many pending requests', {
        clientRequestId: message.clientRequestId ?? null,
      })
      return
    }
    if (message.type === 'apply') {
      if (
        typeof message.batch !== 'object' ||
        message.batch === null ||
        Array.isArray(message.batch)
      ) {
        sendError(client.connection, 'bad-request', 'apply requires a batch object', {
          clientRequestId: message.clientRequestId ?? null,
        })
        return
      }
    }

    const requestId = createId('req')
    const pending = {
      id: requestId,
      client,
      action: message.type === 'inspect' ? 'inspect' : 'execute',
      clientRequestId:
        typeof message.clientRequestId === 'string'
          ? message.clientRequestId
          : undefined,
      timer: null,
    }
    pending.timer = setTimeout(() => {
      if (tab.pending.get(requestId) !== pending) {
        return
      }
      tab.pending.delete(requestId)
      if (client.connection.isOpen) {
        sendError(
          client.connection,
          'request-timeout',
          'the editor did not answer in time',
          {
            requestId,
            clientRequestId: pending.clientRequestId,
          },
        )
      }
    }, requestTimeoutMs)
    pending.timer.unref?.()
    tab.pending.set(requestId, pending)

    if (message.type === 'inspect') {
      tab.connection.send({
        type: 'request',
        requestId,
        action: 'inspect',
      })
    } else {
      tab.connection.send({
        type: 'request',
        requestId,
        action: 'execute',
        batch: message.batch,
      })
    }
  }

  function attachBrowser(connection) {
    const tab = {
      id: createId('tab'),
      connection,
      pairingHash: null,
      client: null,
      pending: new Map(),
      lastSeen: Date.now(),
      lastPing: Date.now(),
    }
    tabs.set(tab.id, tab)
    tab.lastSeen = Date.now()

    connection.handlers.onMessage = (text) => handleBrowserMessage(tab, text)
    connection.handlers.onClose = () => dropTab(tab, 'browser disconnected')

    const issued = issuePairingCode(tab, false)
    connection.send({
      type: 'welcome',
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      tabId: tab.id,
      pairingCode: issued.code,
      pairingExpiresAt: issued.expiresAt,
    })
    sendToBrowser(tab, {
      type: 'pairing-code',
      code: issued.code,
      expiresAt: issued.expiresAt,
    })
  }

  function attachCli(connection) {
    const client = {
      id: createId('cli'),
      connection,
      token: null,
      tabId: null,
      name: null,
      failedAttempts: 0,
      lastSeen: Date.now(),
      authTimer: null,
    }

    client.authTimer = setTimeout(() => {
      if (client.token === null && connection.isOpen) {
        sendError(connection, 'unauthorized', 'pairing timed out')
        connection.close(4003, 'pairing timed out')
      }
    }, authTimeoutMs)
    client.authTimer.unref?.()

    connection.handlers.onMessage = (text) => handleCliMessage(client, text)
    connection.handlers.onClose = () => {
      clearTimeout(client.authTimer)
      if (client.token !== null) {
        dropClient(client, null, 'client disconnected')
      }
    }
  }

  httpServer.on('upgrade', (request, socket, head) => {
    if (closed) {
      writeHttpError(socket, 503, 'Bridge closed')
      return
    }
    if (!isLoopbackAddress(socket.remoteAddress)) {
      writeHttpError(socket, 403, 'Loopback clients only')
      return
    }
    const host = hostnameFromHeader(request.headers.host)
    if (host === null || !isLoopbackHostname(host)) {
      writeHttpError(socket, 403, 'Loopback Host required')
      return
    }
    if (request.method !== 'GET') {
      writeHttpError(socket, 405, 'Method not allowed')
      return
    }
    if (
      request.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !request.headers.connection?.toLowerCase().includes('upgrade') ||
      request.headers['sec-websocket-version'] !== '13' ||
      !validWebSocketKey(request.headers['sec-websocket-key'])
    ) {
      writeHttpError(socket, 400, 'Invalid WebSocket handshake')
      return
    }

    let pathname
    try {
      pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    } catch {
      writeHttpError(socket, 400, 'Invalid request path')
      return
    }

    const isBrowser = pathname === BRIDGE_BROWSER_PATH
    const isCli = pathname === BRIDGE_CLI_PATH
    if (!isBrowser && !isCli) {
      writeHttpError(socket, 404, 'Unknown bridge endpoint')
      return
    }

    const origin = request.headers.origin
    if (isBrowser) {
      const normalized =
        typeof origin === 'string' ? normalizeOrigin(origin) : null
      if (normalized === null || !allowedOrigins.has(normalized)) {
        writeHttpError(socket, 403, 'Origin not allowed')
        return
      }
    } else if (origin !== undefined) {
      writeHttpError(socket, 403, 'CLI connections must not send Origin')
      return
    }

    const key = request.headers['sec-websocket-key']
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${upgradeAccept(key)}\r\n` +
        '\r\n',
    )

    const connection = new WebSocketConnection(socket, Buffer.alloc(0), {
      maxMessageBytes,
      onMessage: null,
      onClose: null,
    })
    if (isBrowser) {
      attachBrowser(connection)
    } else {
      attachCli(connection)
    }
    if (head.length > 0) {
      connection.onData(head)
    }
  })

  const heartbeatTimer = setInterval(() => {
    const now = Date.now()
    for (const tab of [...tabs.values()]) {
      if (now - tab.lastSeen > heartbeatTimeoutMs) {
        dropTab(tab, 'heartbeat timeout')
        continue
      }
      if (now - tab.lastPing >= heartbeatIntervalMs) {
        tab.lastPing = now
        sendToBrowser(tab, { type: 'ping' })
      }
    }
  }, Math.max(1000, Math.min(5000, heartbeatIntervalMs)))
  heartbeatTimer.unref?.()

  return {
    async listen() {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          httpServer.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          httpServer.off('error', onError)
          resolve()
        }
        httpServer.once('error', onError)
        httpServer.once('listening', onListening)
        httpServer.listen(port, '127.0.0.1')
      })
      const address = httpServer.address()
      const actualPort = typeof address === 'object' && address !== null ? address.port : port
      log(
        `listening on ws://127.0.0.1:${actualPort}${BRIDGE_BROWSER_PATH} ` +
          `(origins: ${[...allowedOrigins].join(', ')})`,
      )
      return { port: actualPort }
    },

    get port() {
      const address = httpServer.address()
      return typeof address === 'object' && address !== null
        ? address.port
        : port
    },

    stats() {
      return {
        tabs: tabs.size,
        clients: clients.size,
        pairingCodes: pairingCodes.size,
        pendingRequests: [...tabs.values()].reduce(
          (total, tab) => total + tab.pending.size,
          0,
        ),
      }
    },

    async close() {
      if (closed) {
        return
      }
      closed = true
      clearInterval(heartbeatTimer)
      for (const tab of [...tabs.values()]) {
        dropTab(tab, 'bridge stopped')
      }
      for (const entry of pairingCodes.values()) {
        clearTimeout(entry.expiryTimer)
        clearTimeout(entry.cleanupTimer)
      }
      pairingCodes.clear()
      await new Promise((resolve) => httpServer.close(resolve))
    },
  }
}

function parseArgs(argv) {
  const options = {
    port: DEFAULT_BRIDGE_PORT,
    origins: [],
  }
  let originsProvided = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--port') {
      const value = argv[index + 1]
      index += 1
      if (!/^\d+$/.test(value ?? '')) {
        throw new Error('--port requires an integer')
      }
      options.port = Number(value)
      continue
    }
    if (arg === '--origin') {
      const value = argv[index + 1]
      index += 1
      if (typeof value !== 'string' || normalizeOrigin(value) === null) {
        throw new Error('--origin requires an http(s) origin')
      }
      options.origins.push(normalizeOrigin(value))
      originsProvided = true
      continue
    }
    throw new Error(`unknown argument ${arg}`)
  }
  if (!originsProvided) {
    options.origins = [...DEFAULT_ALLOWED_ORIGINS]
  }
  return options
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }

  if (options.help) {
    console.log(
      'Usage: node scripts/bridge/server.mjs [--port 8787] [--origin http://localhost:5173]...\n' +
        'Binds 127.0.0.1 only. Browser endpoint: /browser. CLI endpoint: /cli.',
    )
    process.exit(0)
  }

  const server = createBridgeServer({
    port: options.port,
    allowedOrigins: options.origins,
  })
  await server.listen()
  const stop = async () => {
    await server.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
