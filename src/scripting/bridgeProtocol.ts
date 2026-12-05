/**
 * Wire protocol for the optional local editor bridge.
 *
 * The browser never listens for connections. It opens one outbound WebSocket
 * to a loopback-only Node companion, then answers `inspect`/`execute` requests
 * by calling the live editor API. CLI processes connect to the companion and
 * must pair with one visible tab before sending requests.
 *
 * This module is deliberately dependency-free and shared by the browser client
 * and the Node companion. Edit payloads are the unchanged versioned DSL from
 * `editDsl.ts`; the bridge only adds transport envelopes.
 */

import type {
  EditBatchRequest,
  EditBatchResult,
  SceneInspection,
} from './editDsl'

/** Version of the bridge envelopes, independent from the edit DSL version. */
export const BRIDGE_PROTOCOL_VERSION = 1 as const

/** Default outbound browser endpoint. */
export const DEFAULT_BRIDGE_URL = 'ws://127.0.0.1:8787/browser' as const
export const DEFAULT_BRIDGE_PORT = 8787 as const

/** Loopback paths served by the companion. */
export const BRIDGE_BROWSER_PATH = '/browser' as const
export const BRIDGE_CLI_PATH = '/cli' as const

/** Maximum size of one WebSocket text message in either direction. */
export const MAX_BRIDGE_MESSAGE_BYTES = 512 * 1024

/** A pairing code is single-use and short-lived. */
export const PAIRING_CODE_TTL_MS = 120_000
export const PAIRING_CODE_LENGTH = 12

/** A CLI connection must pair within this window. */
export const BRIDGE_AUTH_TIMEOUT_MS = 10_000

/** One browser request must answer, fail or time out within this window. */
export const BRIDGE_REQUEST_TIMEOUT_MS = 10_000

/** Dead browser detection uses application-level ping/pong. */
export const BRIDGE_HEARTBEAT_INTERVAL_MS = 15_000
export const BRIDGE_HEARTBEAT_TIMEOUT_MS = 45_000

/** At most this many requests may wait on one tab. */
export const MAX_PENDING_REQUESTS_PER_TAB = 8

/** Failed pairing attempts allowed on one CLI socket. */
export const MAX_PAIR_ATTEMPTS = 5

/** Machine-readable bridge failures. DSL validation stays in `EditBatchResult`. */
export type BridgeErrorCode =
  | 'bad-request'
  | 'malformed'
  | 'too-large'
  | 'unauthorized'
  | 'pairing-invalid'
  | 'pairing-expired'
  | 'pairing-used'
  | 'tab-busy'
  | 'tab-disconnected'
  | 'request-timeout'
  | 'bridge-busy'
  | 'revoked'
  | 'unknown-message'
  | 'protocol-version'
  | 'bridge-error'

/** Paired CLI identity shown in the browser. */
export interface BridgeClientInfo {
  id: string
  name: string
}

/** Server-to-browser messages. */
export type BridgeBrowserInbound =
  | {
      type: 'welcome'
      protocolVersion: typeof BRIDGE_PROTOCOL_VERSION
      tabId: string
      pairingCode: string
      pairingExpiresAt: number
    }
  | {
      type: 'pairing-code'
      code: string | null
      expiresAt: number | null
    }
  | {
      type: 'request'
      requestId: string
      action: 'inspect'
    }
  | {
      type: 'request'
      requestId: string
      action: 'execute'
      batch: EditBatchRequest
    }
  | {
      type: 'client-paired'
      client: BridgeClientInfo
    }
  | {
      type: 'client-disconnected'
      clientId: string
    }
  | { type: 'ping' }
  | { type: 'bridge-error'; code: BridgeErrorCode; message: string }

/** Browser-to-server messages. */
export type BridgeBrowserOutbound =
  | { type: 'pong' }
  | { type: 'new-pairing-code' }
  | {
      type: 'inspect-result'
      requestId: string
      inspection: SceneInspection
    }
  | {
      type: 'apply-result'
      requestId: string
      result: EditBatchResult
    }
  | {
      type: 'request-error'
      requestId: string
      code: BridgeErrorCode
      message: string
    }
  | { type: 'revoke-client'; clientId: string }

/** CLI-to-server messages. The token is connection-bound and never put in a URL. */
export type BridgeCliOutbound =
  | { type: 'pair'; code: string; clientName?: string }
  | { type: 'inspect'; token: string; clientRequestId?: string }
  | {
      type: 'apply'
      token: string
      batch: EditBatchRequest
      clientRequestId?: string
    }
  | { type: 'revoke'; token: string }
  | { type: 'ping' }

/** Server-to-CLI messages. */
export type BridgeCliInbound =
  | {
      type: 'paired'
      protocolVersion: typeof BRIDGE_PROTOCOL_VERSION
      sessionToken: string
      tabId: string
      clientId: string
      clientName: string
    }
  | {
      type: 'inspect-result'
      requestId: string
      clientRequestId?: string
      inspection: SceneInspection
    }
  | {
      type: 'apply-result'
      requestId: string
      clientRequestId?: string
      result: EditBatchResult
    }
  | { type: 'pong' }
  | {
      type: 'error'
      code: BridgeErrorCode
      message: string
      requestId?: string | null
      clientRequestId?: string | null
    }

/** Loopback hosts accepted by the browser client and companion. */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]'
  )
}

/**
 * Validate and canonicalize a browser bridge endpoint. Only loopback `ws:` or
 * `wss:` URLs on `/browser`, without credentials, query or fragment, are
 * accepted. Returns `null` for anything else.
 */
export function normalizeBridgeEndpoint(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }

  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return null
  }
  if (!isLoopbackHostname(url.hostname)) {
    return null
  }
  if (url.username !== '' || url.password !== '') {
    return null
  }
  if (url.search !== '' || url.hash !== '') {
    return null
  }

  if (url.pathname === '' || url.pathname === '/') {
    url.pathname = BRIDGE_BROWSER_PATH
  }
  if (url.pathname !== BRIDGE_BROWSER_PATH) {
    return null
  }

  return url.toString()
}
