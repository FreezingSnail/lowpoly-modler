/**
 * Browser half of the optional local bridge.
 *
 * The controller owns one outbound WebSocket to the loopback companion. It
 * answers only the requests sent to its own tab, using the live editor API.
 * Pairing state is ephemeral: closing or revoking clears the tab code and the
 * paired client, and reconnect never reuses a previous session token.
 */

import type { LiveEditorApi } from './liveEditorApi'
import {
  BRIDGE_PROTOCOL_VERSION,
  DEFAULT_BRIDGE_URL,
  MAX_BRIDGE_MESSAGE_BYTES,
  normalizeBridgeEndpoint,
  type BridgeBrowserInbound,
  type BridgeBrowserOutbound,
  type BridgeClientInfo,
} from './bridgeProtocol'

export type BridgeConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'

export interface BridgeClientState {
  status: BridgeConnectionStatus
  endpoint: string
  tabId: string | null
  pairingCode: string | null
  pairingExpiresAt: number | null
  client: BridgeClientInfo | null
  error: string | null
}

export interface BridgeWebSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((event: unknown) => void) | null
  onclose: ((event: { code: number; reason: string }) => void) | null
}

export interface BridgeClientOptions {
  api: LiveEditorApi
  /** Endpoint shown and used when `connect` receives no override. */
  endpoint?: string
  /** Injectable for tests; defaults to the global WebSocket constructor. */
  createWebSocket?: (url: string) => BridgeWebSocket
}

export interface BridgeClient {
  getState(): BridgeClientState
  subscribe(listener: (state: BridgeClientState) => void): () => void
  connect(endpoint?: string): void
  disconnect(): void
  requestPairingCode(): void
  revokeClient(): void
}

const encoder = new TextEncoder()

function byteLength(value: string): number {
  return encoder.encode(value).byteLength
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function defaultWebSocket(url: string): BridgeWebSocket {
  return new WebSocket(url) as unknown as BridgeWebSocket
}

/**
 * Create a bridge controller bound to one live editor API. The controller does
 * not auto-reconnect: a reconnected tab gets a new id and pairing code, so the
 * user must pair again explicitly.
 */
export function createBridgeClient(
  options: BridgeClientOptions,
): BridgeClient {
  const { api } = options
  const createWebSocket = options.createWebSocket ?? defaultWebSocket
  const listeners = new Set<(state: BridgeClientState) => void>()

  let socket: BridgeWebSocket | null = null
  let authTimer: ReturnType<typeof setTimeout> | null = null
  let manualClose = false
  let state: BridgeClientState = {
    status: 'disconnected',
    endpoint: options.endpoint ?? DEFAULT_BRIDGE_URL,
    tabId: null,
    pairingCode: null,
    pairingExpiresAt: null,
    client: null,
    error: null,
  }

  function publish(patch: Partial<BridgeClientState>): void {
    state = { ...state, ...patch }
    for (const listener of listeners) {
      listener(state)
    }
  }

  function clearAuthTimer(): void {
    if (authTimer !== null) {
      clearTimeout(authTimer)
      authTimer = null
    }
  }

  function clearTabState(): void {
    publish({
      tabId: null,
      pairingCode: null,
      pairingExpiresAt: null,
      client: null,
    })
  }

  function send(value: BridgeBrowserOutbound): boolean {
    if (socket === null || state.status !== 'connected') {
      return false
    }
    try {
      const text = JSON.stringify(value)
      if (byteLength(text) > MAX_BRIDGE_MESSAGE_BYTES) {
        return false
      }
      socket.send(text)
      return true
    } catch {
      return false
    }
  }

  function sendRequestError(
    requestId: string,
    code: 'too-large' | 'bridge-error',
    message: string,
  ): void {
    send({ type: 'request-error', requestId, code, message })
  }

  function respondToRequest(message: Record<string, unknown>): void {
    const requestId = message.requestId
    if (typeof requestId !== 'string') {
      return
    }

    if (message.action === 'inspect') {
      try {
        const inspection = api.inspect()
        if (!send({ type: 'inspect-result', requestId, inspection })) {
          sendRequestError(
            requestId,
            'too-large',
            'inspection exceeds the bridge message limit',
          )
        }
      } catch (error) {
        sendRequestError(
          requestId,
          'bridge-error',
          error instanceof Error ? error.message : 'inspection failed',
        )
      }
      return
    }

    if (message.action === 'execute') {
      try {
        const result = api.execute(message.batch)
        if (!send({ type: 'apply-result', requestId, result })) {
          sendRequestError(
            requestId,
            'too-large',
            'edit result exceeds the bridge message limit',
          )
        }
      } catch (error) {
        sendRequestError(
          requestId,
          'bridge-error',
          error instanceof Error ? error.message : 'execution failed',
        )
      }
    }
  }

  function handleMessage(current: BridgeWebSocket, data: unknown): void {
    if (socket !== current) {
      return
    }
    if (typeof data !== 'string' || byteLength(data) > MAX_BRIDGE_MESSAGE_BYTES) {
      publish({ error: 'Bridge sent an oversized or non-text message' })
      return
    }

    let message: unknown
    try {
      message = JSON.parse(data)
    } catch {
      publish({ error: 'Bridge sent malformed JSON' })
      return
    }
    if (!isRecord(message) || typeof message.type !== 'string') {
      publish({ error: 'Bridge sent an unknown message' })
      return
    }

    const inbound = message as unknown as BridgeBrowserInbound
    switch (inbound.type) {
      case 'welcome':
        if (
          inbound.protocolVersion !== BRIDGE_PROTOCOL_VERSION ||
          typeof inbound.tabId !== 'string'
        ) {
          publish({ error: 'Bridge protocol version mismatch' })
          current.close(4000, 'protocol mismatch')
          return
        }
        clearAuthTimer()
        publish({
          status: 'connected',
          tabId: inbound.tabId,
          pairingCode:
            typeof inbound.pairingCode === 'string' &&
            inbound.pairingCode.length > 0
              ? inbound.pairingCode
              : state.pairingCode,
          pairingExpiresAt:
            typeof inbound.pairingExpiresAt === 'number'
              ? inbound.pairingExpiresAt
              : state.pairingExpiresAt,
          error: null,
        })
        return
      case 'pairing-code':
        publish({
          pairingCode:
            typeof inbound.code === 'string' ? inbound.code : null,
          pairingExpiresAt:
            typeof inbound.expiresAt === 'number' ? inbound.expiresAt : null,
        })
        return
      case 'request':
        respondToRequest(message)
        return
      case 'client-paired':
        if (isRecord(inbound.client)) {
          const id = inbound.client.id
          const name = inbound.client.name
          if (typeof id === 'string' && typeof name === 'string') {
            publish({
              client: { id, name },
              pairingCode: null,
              pairingExpiresAt: null,
            })
          }
        }
        return
      case 'client-disconnected':
        if (state.client !== null && state.client.id === inbound.clientId) {
          publish({ client: null })
        }
        return
      case 'ping':
        send({ type: 'pong' })
        return
      case 'bridge-error':
        publish({
          error:
            typeof inbound.message === 'string'
              ? inbound.message
              : 'Bridge error',
        })
        return
      default:
        publish({ error: 'Bridge sent an unknown message' })
    }
  }

  function handleClose(current: BridgeWebSocket, event: { code: number }): void {
    if (socket !== current) {
      return
    }
    socket = null
    clearAuthTimer()
    const reason =
      !manualClose && event.code !== 1000
        ? `Bridge disconnected (code ${event.code})`
        : null
    publish({
      status: 'disconnected',
      error: state.error ?? reason,
    })
    clearTabState()
    manualClose = false
  }

  function connect(endpoint?: string): void {
    const normalized = normalizeBridgeEndpoint(endpoint ?? state.endpoint)
    if (normalized === null) {
      publish({
        status: 'disconnected',
        error:
          'Bridge URL must be ws:// or wss:// on localhost, 127.0.0.1 or [::1] with path /browser',
      })
      return
    }

    if (socket !== null) {
      const previous = socket
      socket = null
      manualClose = true
      try {
        previous.close(1000, 'reconnecting')
      } catch {
        // Ignore close races; handlers are detached by the identity check.
      }
    }
    clearAuthTimer()

    manualClose = false
    publish({
      status: 'connecting',
      endpoint: normalized,
      tabId: null,
      pairingCode: null,
      pairingExpiresAt: null,
      client: null,
      error: null,
    })

    let current: BridgeWebSocket
    try {
      current = createWebSocket(normalized)
    } catch (error) {
      publish({
        status: 'disconnected',
        error:
          error instanceof Error
            ? error.message
            : 'Could not open the bridge connection',
      })
      return
    }

    socket = current
    current.onopen = () => {
      if (socket !== current) {
        return
      }
      authTimer = setTimeout(() => {
        if (socket === current && state.status === 'connecting') {
          publish({ error: 'Bridge did not send a welcome message' })
          current.close(4000, 'welcome timeout')
        }
      }, 10_000)
    }
    current.onmessage = (event) => handleMessage(current, event.data)
    current.onerror = () => {
      if (socket === current) {
        publish({ error: 'Bridge connection failed' })
      }
    }
    current.onclose = (event) => handleClose(current, event)
  }

  function disconnect(): void {
    manualClose = true
    clearAuthTimer()
    const current = socket
    socket = null
    if (current !== null) {
      try {
        current.close(1000, 'user disconnected')
      } catch {
        // A closed socket needs no further cleanup.
      }
    }
    publish({
      status: 'disconnected',
      tabId: null,
      pairingCode: null,
      pairingExpiresAt: null,
      client: null,
      error: null,
    })
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    connect,
    disconnect,
    requestPairingCode() {
      send({ type: 'new-pairing-code' })
    },
    revokeClient() {
      if (state.client !== null) {
        send({ type: 'revoke-client', clientId: state.client.id })
      }
    },
  }
}
